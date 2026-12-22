import {
  routerConnectionLabel,
  routerEndpoint,
  type RouterConnection as Connection,
  type RouterInfo as Info,
} from "./agent-auth-router-connection.js";
import {
  RouterUnavailable,
  RouterPoolEvidenceChanged,
  RouterSwitchShutdownFailed,
  routerLoginRequired,
  routerOffline,
  routerRequest,
  sanitizeRouterOverview,
} from "./agent-auth-router-control.js";
import {
  fetchRouterDashboard,
  openRouterDashboardStream,
  type DashboardStreamOptions,
  type DashboardStreamResult,
} from "./agent-auth-router-dashboard.js";
import {
  type RouterTransport,
  routerTransport,
} from "./agent-auth-router-transport.js";
export {
  RouterUnavailable,
  RouterRefusedBeforeProvider,
  defaultRouterSocket,
  validateRouterSocket,
  routerRequest,
} from "./agent-auth-router-control.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  routerModelSupportsThinking,
  routerModelSupportsServiceTier,
  sanitizeRouterCliModels,
} from "@yep-anywhere/shared";
import {
  resolveRouterSessionModel,
  routerThinkingOption,
  type AgentAuthRouterDashboardRange,
  type AgentAuthRouterDashboardResponse,
} from "@yep-anywhere/shared/agent-auth-router";
import type {
  ModelInfo,
  ThinkingConfig,
  EffortLevel,
  ThinkingOption,
  AgentAuthRouterOverview,
  AgentAuthRouterPool,
  AgentAuthRouterPoolInput,
  AgentAuthRouterPoolPolicy,
  AgentAuthRouterSessionSize,
  AgentAuthRouterSelectionList,
} from "@yep-anywhere/shared";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/SessionMetadataService.js";
import { mapClaudeCliModels } from "../sdk/providers/claude-model-catalog.js";
import { RouterConnections } from "./agent-auth-router-connections.js";
import { RouterStore, type Allocation } from "./agent-auth-router-store.js";
import {
  ROUTER_POOL_GRACE_MS,
  ROUTER_PROBE_TIMEOUT_MS,
  resolveUnpinnedRouter,
  type RouterOffer,
  type UnpinnedRouterSelection,
} from "./router-target-resolution.js";

/** AAR accepts the gateway token in `x-aar-gateway-token`. */
const GATEWAY_TOKEN_HEADER = "gateway-token-header-v1";
/** AAR supports Antigravity control plane (grants, pools, catalog, quotas). */
const ANTIGRAVITY_CONTROL = "antigravity-control-v1";
export const ANTIGRAVITY_ROUTER_SWITCH_STORES =
  "Antigravity direct and router sessions use separate native stores. Only switching between router accounts is supported.";
/** AAR tracks Codex credits and admits pool sessions that allow them. */
const CREDITS = "credits-v1";
/** AAR accepts a fresh pool admission's capacity hint (`sessionSize`). */
const SESSION_SIZE = "session-size-v1";
const SESSION_SIZES: readonly string[] = ["small", "standard", "large"];

export interface RouterLaunch {
  models?: ModelInfo[];
  /** Codex's model catalog on the router, when the binding describes one. */
  modelCatalogUrl?: string;
  supportsWebsockets?: boolean;
  /**
   * Present the gateway token in AAR's dedicated header so Claude Code keeps
   * this computer's claude.ai login, and with it claude.ai connectors.
   */
  claudeAiConnectors?: boolean;
  /** Dedicated profile directory for AAR-routed Antigravity sessions. */
  profileDir?: string;
  bindingId: string;
  accountId: string;
  baseUrl: string;
  token: string;
}
export interface RouterAccount {
  displayName?: string;
  directAccountAccess?: boolean;
  id: string;
  provider: "claude" | "codex" | "antigravity";
  enabled: boolean;
  renewal: string;
}
export type RouterModel = ModelInfo;

export type RouterBindingRef = NonNullable<SessionMetadata["routerBinding"]>;

/** AAR's answer to a prepare: the account a pool picked, and why. */
interface PreparedPin {
  accountId: string;
  poolId?: string;
  policy?: AgentAuthRouterPoolPolicy;
  reason?: string;
  observedAt?: string;
}

/**
 * The launch selection for a new session derived from a routed session
 * (plan 183): a fresh pick from the source's pool with the source's policy
 * (a Manual pool pin names its account), or the source's explicit account.
 * It never names the source's allocation, so the new session gets its own
 * pin and token. Forks and clones use `inheritBinding` instead.
 */
export function routerSelectionFromBinding(binding: RouterBindingRef): {
  routerId: string;
  routerPoolId?: string;
  routerAccountId?: string;
  routerPolicy?: string;
  routerClaudeAiConnectors?: true;
} {
  return {
    routerId: binding.routerId,
    ...(binding.poolId
      ? {
          routerPoolId: binding.poolId,
          ...(binding.policy ? { routerPolicy: binding.policy } : {}),
          ...(binding.policy === "manual"
            ? { routerAccountId: binding.accountId }
            : {}),
        }
      : { routerAccountId: binding.accountId }),
    ...(binding.claudeAiConnectors && binding.provider === "claude"
      ? { routerClaudeAiConnectors: true as const }
      : {}),
  };
}

const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const token = (prefix: string) =>
  prefix + randomBytes(32).toString("base64url");
/**
 * Map each Claude account's CLI rows through the direct list's pipeline, so
 * pool and direct pickers agree. Rows are dropped unless the router
 * advertises them, and are bounded before mapping.
 */
function withCliModels<T>(overview: T, info: Info): T {
  const sanitized = sanitizeRouterOverview(overview);
  const accounts = (sanitized as { accounts?: unknown } | null)?.accounts;
  if (!Array.isArray(accounts)) return sanitized;
  const supported = info.capabilities.includes("catalog-cli-models-v1");
  return {
    ...sanitized,
    serviceTierSelection: info.capabilities.includes("service-tiers-v1"),
    creditsSelection: info.capabilities.includes(CREDITS),
    sessionSizeSelection: info.capabilities.includes(SESSION_SIZE),
    accounts: accounts.map((account: Record<string, unknown>) => {
      const { cliModels, cliModelsAt, ...rest } = account;
      const rows =
        supported && account.provider === "claude"
          ? sanitizeRouterCliModels(cliModels)
          : undefined;
      if (!rows?.length) return rest;
      return {
        ...rest,
        cliModels: mapClaudeCliModels(rows),
        ...(typeof cliModelsAt === "string" ? { cliModelsAt } : {}),
      };
    }),
  };
}
/**
 * Account and pool names are display labels the session keeps after AAR is
 * down or the account is gone, so recovery can name what to re-enable.
 */
function routerLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip them
  const label = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return label ? label.slice(0, 80) : undefined;
}
export class AgentAuthRouter {
  private readonly store: RouterStore;
  private readonly connections: RouterConnections;
  readonly antigravityProfileDir: string;

  constructor(
    dataDir: string,
    readonly metadata?: SessionMetadataService,
    /** This computer's claude.ai login, read without inference; null without one. */
    private readonly claudeAiLogin?: () => Promise<{ email?: string } | null>,
  ) {
    const directory = join(dataDir, "agent-auth-router");
    this.antigravityProfileDir = join(directory, "antigravity-home");
    this.store = new RouterStore(directory);
    this.connections = new RouterConnections(this.store);
  }

  async close() {
    this.connections.close();
    await this.store.drain();
  }

  connect(
    socketPath?: string,
    options?: { label?: string; connectionId?: string },
  ) {
    return this.connections.connect(socketPath, options);
  }

  connectHosted(url: string, name?: string, label?: string) {
    return this.connections.connectHosted(url, name, label);
  }

  pairingStatus(target?: string) {
    return this.connections.pairingStatus(target);
  }

  cancelPairing(target?: string) {
    return this.connections.cancelPairing(target);
  }

  updateConnection(
    target: string,
    update: { label?: string | null; isDefault?: true },
  ) {
    return this.connections.updateConnection(target, update);
  }

  summary(target?: string) {
    return this.connections.summary(target);
  }

  summaries() {
    return this.connections.summaries();
  }

  recovery(target?: string) {
    return this.connections.recovery(target);
  }

  recoveryAll() {
    return this.connections.recoveryAll();
  }

  disconnect(target?: string) {
    return this.connections.disconnect(target);
  }

  async retryCancellations(target?: string) {
    const { id } = this.connections.connected(target);
    return this.store.serializeConnection(id, async () => {
      const c = this.connections.requireConnected(this.store.byId(id));
      await this.connections.info(c);
      await this.flushCancellations(c);
      return this.summary(id);
    });
  }
  async accounts(target?: string): Promise<{ accounts: RouterAccount[] }> {
    const c = this.connections.connected(target);
    await this.connections.info(c);
    return routerRequest(routerEndpoint(c), "/v1/accounts", c.token);
  }
  async catalog(
    accountId: string,
    target?: string,
  ): Promise<{ models: RouterModel[] }> {
    return this.connectionCatalog(
      this.connections.connected(target),
      accountId,
    );
  }
  private async connectionCatalog(
    c: Connection,
    accountId: string,
  ): Promise<{ models: RouterModel[] }> {
    await this.connections.info(c);
    return routerRequest(routerEndpoint(c), "/v1/catalog", c.token, {
      accountId,
    });
  }
  async quotas(accountId: string, target?: string): Promise<unknown> {
    const c = this.connections.connected(target);
    await this.connections.info(c);
    return routerRequest(routerEndpoint(c), "/v1/quotas", c.token, {
      accountId,
    });
  }
  private async flushCancellations(c: Connection): Promise<void> {
    for (const allocation of Object.values(this.store.allocations)) {
      if (
        allocation.connectionId !== c.id ||
        !allocation.cancelled ||
        allocation.cancellationAcknowledged
      )
        continue;
      await routerRequest(routerEndpoint(c), "/v1/bindings/cancel", c.token, {
        id: allocation.id,
      });
      await this.store.saveAllocation({
        ...allocation,
        cancellationAcknowledged: true,
      });
    }
  }
  async poolOperation<T>(
    path: string,
    body: object,
    target?: string,
  ): Promise<T> {
    const { id } = this.connections.connected(target);
    return this.store.serializeConnection(id, async () => {
      const c = this.connections.requireConnected(this.store.byId(id));
      const info = await this.connections.info(c);
      if (!info.capabilities.includes("pools-v1"))
        throw new RouterUnavailable(
          409,
          "Update AAR to use pools and the quota overview.",
          "unsupported",
        );
      const ownerManaged = info.capabilities.includes("router-owned-pools-v1");
      if (
        ownerManaged &&
        (path === "/v1/pools/save" || path === "/v1/pools/remove")
      )
        throw new RouterUnavailable(
          403,
          "Manage accounts, pools and grants in Agent Auth Router.",
          "operation-rejected",
        );
      const result = await routerRequest<T>(
        routerEndpoint(c),
        path,
        c.token,
        body,
      );
      // The router's own policy list and labels pass through unchanged.
      if (path === "/v1/overview" || path === "/v1/overview/refresh")
        return {
          ...withCliModels(result, info),
          canManagePools: !ownerManaged,
          admissionRefresh: info.capabilities.includes("admission-refresh-v1"),
        };
      return result;
    });
  }
  /** Best effort: a missing label never blocks a launch. */
  private async poolLabel(
    c: Connection,
    poolId: string,
  ): Promise<string | undefined> {
    try {
      const { pools } = await routerRequest<AgentAuthRouterOverview>(
        routerEndpoint(c),
        "/v1/overview",
        c.token,
        {},
      );
      return routerLabel(pools.find((p) => p.id === poolId)?.name);
    } catch {
      return undefined;
    }
  }
  private readonly discoveryJobs = new Map<
    string,
    Promise<AgentAuthRouterOverview | null>
  >();
  /** On-demand support observation, with no account/provider I/O or state mutation. */
  async supportsServiceTierSelectionForSession(
    sessionId: string,
  ): Promise<boolean> {
    const binding = this.metadata?.getMetadata(sessionId)?.routerBinding;
    const c = binding && this.boundConnection(binding);
    if (c?.state !== "connected") return false;
    try {
      return (await this.connections.info(c)).capabilities.includes(
        "service-tiers-v1",
      );
    } catch (error) {
      if (error instanceof RouterUnavailable) return false;
      throw error;
    }
  }
  private validateSelectionProvider(
    provider: unknown,
  ): asserts provider is "claude" | "codex" | "antigravity" {
    if (
      provider !== "claude" &&
      provider !== "codex" &&
      provider !== "antigravity"
    )
      throw new RouterUnavailable(400, "Invalid router provider");
  }

  async selection(
    provider: unknown,
    target?: string,
  ): Promise<AgentAuthRouterOverview | null> {
    this.validateSelectionProvider(provider);
    const c = this.store.resolveConnection(target);
    if (!c) return null;
    return this.selectionForConnection(
      this.connections.requireConnected(c),
      provider,
    );
  }

  async selectionAll(provider: unknown): Promise<AgentAuthRouterSelectionList> {
    this.validateSelectionProvider(provider);
    const connections = this.store.connections.filter(
      (c) => c.state === "connected",
    );
    const defaultRouterId = this.store.defaultRouterId;
    const results = await Promise.allSettled(
      connections.map((c) => this.selectionForConnection(c, provider)),
    );
    return {
      defaultRouterId,
      routers: connections.map((c, index) => {
        const result = results[index]!;
        const issue =
          result.status === "rejected"
            ? result.reason instanceof RouterUnavailable
              ? result.reason
              : routerOffline()
            : undefined;
        return {
          routerId: c.routerId,
          connectionId: c.id,
          label: routerConnectionLabel(c),
          kind: c.kind ?? "local",
          ...(c.kind === "hosted" ? { host: new URL(c.origin).host } : {}),
          isDefault: c.routerId === defaultRouterId,
          overview: result.status === "fulfilled" ? result.value : null,
          ...(issue
            ? { error: { code: issue.code, message: issue.message } }
            : {}),
        };
      }),
    };
  }

  private selectionForConnection(
    connection: Connection,
    provider: "claude" | "codex" | "antigravity",
  ): Promise<AgentAuthRouterOverview | null> {
    const key = `${connection.id}:${provider}`;
    let job = this.discoveryJobs.get(key);
    if (!job) {
      job = this.store
        .serializeConnection(connection.id, async () => {
          const c = this.connections.requireConnected(
            this.store.byId(connection.id),
          );
          const info = await this.connections.info(c);
          if (
            provider === "antigravity" &&
            !info.capabilities.includes(ANTIGRAVITY_CONTROL)
          )
            return null;
          const result = await routerRequest<AgentAuthRouterOverview>(
            routerEndpoint(c),
            "/v1/selection",
            c.token,
            { provider },
          );
          if (
            provider === "claude" &&
            this.claudeAiLogin &&
            info.capabilities.includes(GATEWAY_TOKEN_HEADER)
          )
            return {
              ...withCliModels(result, info),
              claudeAiConnectors: { login: await this.claudeAiLogin() },
            };
          return withCliModels(result, info);
        })
        .finally(() => this.discoveryJobs.delete(key));
      this.discoveryJobs.set(key, job);
    }
    return job;
  }
  overview(
    body: {
      poolId?: string;
      model?: string;
      policy?: AgentAuthRouterPoolPolicy;
    } = {},
    target?: string,
  ): Promise<AgentAuthRouterOverview> {
    return this.poolOperation("/v1/overview", body, target);
  }
  private normalizeDashboardOverview(
    overview: AgentAuthRouterOverview,
    info: Info,
  ): AgentAuthRouterOverview {
    return {
      ...withCliModels(overview, info),
      canManagePools: !info.capabilities.includes("router-owned-pools-v1"),
      admissionRefresh: info.capabilities.includes("admission-refresh-v1"),
    };
  }
  async dashboard(
    range: AgentAuthRouterDashboardRange,
    target?: string,
  ): Promise<AgentAuthRouterDashboardResponse> {
    const c = this.connections.connected(target);
    const info = await this.connections.info(c);
    return fetchRouterDashboard(
      c,
      info,
      range,
      (overview, routerInfo) =>
        this.normalizeDashboardOverview(overview, routerInfo),
      () => this.overview({}, c.id),
    );
  }
  async openDashboardStream(
    range: AgentAuthRouterDashboardRange,
    target: string | undefined,
    signal: AbortSignal,
    options?: DashboardStreamOptions,
  ): Promise<DashboardStreamResult> {
    const c = this.connections.connected(target);
    const info = await this.connections.info(c);
    return openRouterDashboardStream(
      c,
      info,
      range,
      signal,
      (overview, i) => this.normalizeDashboardOverview(overview, i),
      options,
    );
  }
  refreshOverview(
    body: {
      accountId: string;
      poolId?: string;
      model?: string;
    },
    target?: string,
  ): Promise<AgentAuthRouterOverview> {
    return this.poolOperation("/v1/overview/refresh", body, target);
  }
  savePool(body: AgentAuthRouterPoolInput, target?: string): Promise<unknown> {
    return this.poolOperation("/v1/pools/save", body, target);
  }
  removePool(
    body: { id: string; revision: number },
    target?: string,
  ): Promise<unknown> {
    return this.poolOperation("/v1/pools/remove", body, target);
  }
  /** Failed fresh launches never leave a usable credential intentionally retained. */
  cancel(sessionId: string): Promise<void> {
    return this.store.serializeSession(sessionId, async () => {
      const ref = this.metadata?.getMetadata(sessionId)?.routerBinding;
      const allocation = ref && this.store.allocations[ref.id];
      if (!ref || !allocation || this.switchedInIds.has(allocation.id)) return;
      await this.store.serializeConnection(
        allocation.connectionId,
        async () => {
          const current = this.store.allocations[allocation.id]!;
          await this.store.saveAllocation({ ...current, cancelled: true });
          const c = this.connections.requireConnected(
            this.boundConnection(ref),
          );
          await this.connections.info(c);
          await this.flushCancellations(c);
        },
      );
    });
  }

  /** Grace a found pool gives slower routers; tests shorten it. */
  unpinnedPoolGraceMs = ROUTER_POOL_GRACE_MS;
  /**
   * The router for a fresh pin: exactly the explicit `routerId`, or the only
   * connected router, or the connected router that offers the selection.
   */
  private async freshConnection(
    routerId: string | undefined,
    selection: UnpinnedRouterSelection,
  ): Promise<Connection> {
    const connected = this.store.connections.filter(
      (c) => c.state === "connected",
    );
    if (routerId === undefined && connected.length === 1) return connected[0]!;
    if (routerId !== undefined || !connected.length)
      return this.connections.connected(routerId);
    const { provider, poolId, accountId } = selection;
    const timeoutMs = ROUTER_PROBE_TIMEOUT_MS;
    return resolveUnpinnedRouter(
      connected,
      selection,
      async (c): Promise<RouterOffer> => {
        const info = await this.connections.info(c, timeoutMs);
        if (poolId) {
          if (
            !info.capabilities.includes("pools-v1") ||
            (provider === "antigravity" &&
              !info.capabilities.includes(ANTIGRAVITY_CONTROL))
          )
            return "none";
          // The overview reads AAR's registry; selection would probe upstream.
          const { pools } = await routerRequest<{ pools?: unknown }>(
            routerEndpoint(c),
            "/v1/overview",
            c.token,
            {},
            { timeoutMs },
          );
          return Array.isArray(pools) &&
            pools.some((p: Partial<AgentAuthRouterPool> | null) => {
              return p?.id === poolId && p.provider === provider;
            })
            ? "offered"
            : "none";
        }
        const { accounts } = await routerRequest<{ accounts?: unknown }>(
          routerEndpoint(c),
          "/v1/accounts",
          c.token,
          undefined,
          { timeoutMs },
        );
        // A pool-only account cannot be pinned directly.
        const account = Array.isArray(accounts)
          ? (accounts as (Partial<RouterAccount> | null)[]).find(
              (a) =>
                !!a &&
                a.id === accountId &&
                a.provider === provider &&
                a.directAccountAccess !== false,
            )
          : undefined;
        if (!account) return "none";
        return account.enabled === false ? "disabled" : "offered";
      },
      this.unpinnedPoolGraceMs,
    );
  }

  private boundConnection(binding: RouterBindingRef): Connection | undefined {
    const allocation = this.store.allocations[binding.id];
    const c = allocation && this.store.byId(allocation.connectionId);
    return c?.routerId === binding.routerId ? c : undefined;
  }
  /**
   * Refuse before copying a transcript whose child could not inherit this
   * session's pin. Synchronous, so a fork never starts on a stale connection.
   */
  assertInheritable(parentSessionId: string): void {
    const binding = this.metadata?.getMetadata(parentSessionId)?.routerBinding;
    if (binding) this.inheritable(binding);
  }
  private inheritable(binding: NonNullable<SessionMetadata["routerBinding"]>): {
    c: Connection;
    source: Allocation;
  } {
    const c = this.boundConnection(binding);
    const source = this.store.allocations[binding.id];
    if (
      !source ||
      source.cancelled ||
      !source.accountId ||
      c?.state !== "connected"
    )
      throw new RouterUnavailable(
        409,
        "This session lost its router binding, so a copy could not keep its account. Start a new session instead.",
      );
    return { c, source };
  }
  /**
   * Give a forked or cloned child its own binding for the parent's account:
   * a separate allocation and token, never a reselection
   * (docs/tactical/150-ya-owned-session-ids.md step 8). The router prepares
   * and commits it at the child's first launch, like any pinned resume, and a
   * rejection there stays retryable. The child's metadata is written first,
   * so a failure after that leaves a child that refuses to launch; the
   * Supervisor discards a copy whose inheritance fails at all.
   */
  inheritBinding(
    parentSessionId: string,
    childSessionId: string,
  ): Promise<void> {
    return this.store.serializeSession(parentSessionId, async () => {
      const metadata = this.metadata;
      if (!metadata)
        throw new RouterUnavailable(409, "Router metadata unavailable");
      const parent = metadata.getMetadata(parentSessionId)?.routerBinding;
      if (!parent) return;
      const writeInheritance = async () => {
        const c = this.boundConnection(parent);
        const id = randomUUID();
        await metadata.updateMetadata(childSessionId, {
          routerBinding: {
            id,
            routerId: parent.routerId,
            routerLabel: c ? routerConnectionLabel(c) : parent.routerLabel,
            accountId: parent.accountId,
            accountDisplayName: parent.accountDisplayName,
            provider: parent.provider,
            ...(parent.poolId
              ? {
                  poolId: parent.poolId,
                  poolName: parent.poolName,
                  policy: "manual",
                }
              : {}),
            ...(parent.claudeAiConnectors ? { claudeAiConnectors: true } : {}),
            reason: "Inherited from the copied session's account",
          },
        });
        const { c: connected, source } = this.inheritable(parent);
        await this.store.saveAllocation({
          id,
          connectionId: connected.id,
          accountId: source.accountId,
          ...(source.poolId
            ? {
                poolId: source.poolId,
                policy: "manual" as const,
                requestedAccountId: source.accountId,
              }
            : {}),
          provider: source.provider,
          model: source.model,
          thinking: source.thinking,
          serviceTier:
            metadata.getMetadata(childSessionId)?.effectiveLaunchSettings
              ?.serviceTier ?? undefined,
          ...(source.claudeAiConnectors ? { claudeAiConnectors: true } : {}),
          token: token("aar_"),
        });
      };
      const allocation = this.store.allocations[parent.id];
      if (allocation)
        await this.store.serializeConnection(
          allocation.connectionId,
          writeInheritance,
        );
      else await writeInheritance();
    });
  }
  async validateSessionSettings(
    sessionId: string,
    model: string | undefined,
    settings?: {
      thinking?: ThinkingConfig;
      effort?: EffortLevel;
      serviceTier?: string;
    },
  ): Promise<void> {
    const binding = this.metadata?.getMetadata(sessionId)?.routerBinding;
    if (!binding) return;
    const allocation = this.store.allocations[binding.id];
    const c = this.boundConnection(binding);
    if (!allocation || c?.state !== "connected")
      throw new RouterUnavailable(409, "Session router binding unavailable");
    const info = await this.connections.info(c);
    if (
      settings?.serviceTier &&
      !info.capabilities.includes("service-tiers-v1")
    )
      throw new RouterUnavailable(
        409,
        "Update AAR to select a speed tier.",
        "unsupported",
      );
    const { models } = await this.connectionCatalog(c, binding.accountId);
    this.assertServedModel(
      models,
      model ?? allocation.model,
      routerThinkingOption(settings),
      settings?.serviceTier,
      binding.provider,
    );
  }
  private assertServedModel(
    models: ModelInfo[],
    model: string,
    thinking: ThinkingOption,
    serviceTier: string | undefined,
    provider: string,
  ): void {
    const row = models.find((m) => m.id === model);
    if (!routerModelSupportsThinking(row, thinking, provider))
      throw new RouterUnavailable(
        409,
        "The pinned account does not support the selected model and thinking level",
      );
    if (!routerModelSupportsServiceTier(row, serviceTier))
      throw new RouterUnavailable(
        409,
        "The pinned account does not support the selected speed tier",
      );
  }
  /** The checked transport on a binding response. */
  private bindingTransport(
    info: Info,
    c: Connection,
    allocation: Allocation,
    state: "prepared-or-committed" | "committed",
    response: unknown,
  ): RouterTransport {
    const { id, accountId, provider } = allocation;
    return routerTransport(
      info,
      { id, routerId: c.routerId, accountId, provider, state },
      response,
    );
  }
  /** Reserve an allocation in AAR; a pool reservation names its account. */
  private preparePin(
    c: Connection,
    info: Info,
    allocation: Allocation,
  ): Promise<PreparedPin> {
    return routerRequest<PreparedPin>(
      routerEndpoint(c),
      allocation.poolId ? "/v1/pools/prepare" : "/v1/bindings/prepare",
      c.token,
      {
        id: allocation.id,
        provider: allocation.provider,
        ...(allocation.poolId
          ? {
              poolId: allocation.poolId,
              // Routers before 2026-10-11 admit only policies a client lists.
              supportedPolicies: info.supportedPolicies ?? [
                "manual",
                "round-robin",
              ],
              policy: allocation.policy,
              accountId: allocation.requestedAccountId,
            }
          : { accountId: allocation.accountId }),
        model: allocation.model,
        thinking: allocation.thinking,
        ...(allocation.serviceTier
          ? { serviceTier: allocation.serviceTier }
          : {}),
        ...(allocation.allowCredits ? { allowCredits: true } : {}),
        ...(allocation.sessionSize
          ? { sessionSize: allocation.sessionSize }
          : {}),
        tokenHash: hash(allocation.token),
      },
    );
  }
  private async commitPin(
    c: Connection,
    info: Info,
    allocation: Allocation,
    selected: PreparedPin,
  ): Promise<RouterTransport> {
    // Refuse an unusable transport before the reservation takes a pool turn.
    this.bindingTransport(
      info,
      c,
      allocation,
      "prepared-or-committed",
      selected,
    );
    const response = await routerRequest<unknown>(
      routerEndpoint(c),
      "/v1/bindings/commit",
      c.token,
      { id: allocation.id },
    );
    return this.bindingTransport(info, c, allocation, "committed", response);
  }
  /** The session record of a prepared pool pin. */
  private poolBinding(
    c: Connection,
    info: Info,
    allocation: Allocation & { poolId: string },
    selected: PreparedPin,
    names: { account?: string; pool?: string },
  ): RouterBindingRef {
    return {
      id: allocation.id,
      routerId: c.routerId,
      routerLabel: routerConnectionLabel(c),
      accountId: selected.accountId,
      accountDisplayName: names.account,
      provider: allocation.provider,
      poolId: allocation.poolId,
      poolName: names.pool,
      policy: selected.policy,
      policyLabel: routerLabel(
        info.policies?.find((p) => p.id === selected.policy)?.label,
      ),
      reason: selected.reason,
      observedAt: selected.observedAt,
      ...(allocation.claudeAiConnectors ? { claudeAiConnectors: true } : {}),
    };
  }
  /** A fresh allocation the router refused: nothing ran on it, so cancel it. */
  private async discardRefused(
    c: Connection,
    allocation: Allocation,
  ): Promise<void> {
    await this.store.saveAllocation({
      ...allocation,
      cancelled: true,
      refusedBeforeCommit: true,
    });
    try {
      await this.flushCancellations(c);
    } catch {
      /* Durable cleanup remains available in Settings. */
    }
  }
  /** Cancel a replaced allocation; failed cleanup stays retryable in Settings. */
  private async retire(binding: RouterBindingRef): Promise<void> {
    const saved = this.store.allocations[binding.id];
    if (!saved) return;
    await this.store.serializeConnection(saved.connectionId, async () => {
      const allocation = this.store.allocations[binding.id];
      if (!allocation || allocation.cancelled) return;
      await this.store.saveAllocation({ ...allocation, cancelled: true });
      try {
        const c = this.connections.requireConnected(
          this.boundConnection(binding),
        );
        await this.connections.info(c);
        await this.flushCancellations(c);
      } catch {
        /* Durable cleanup remains available in Settings. */
      }
    });
  }
  /**
   * Move a session to a pool account, or to Direct with a null target
   * (docs/tactical/185-switch-session-router-account.md). The new pin is
   * prepared, checked against the session's model and committed before
   * anything changes, so a refusal leaves the pin and process alone. Then the
   * binding is saved, `stop` kills the provider process that holds the old
   * credential (the next message resumes on the new pin), and the old
   * allocation is cancelled.
   */
  async switchBinding(
    sessionId: string,
    target: { routerId?: string; poolId: string; accountId: string } | null,
    session: {
      provider: "claude" | "codex" | "antigravity";
      /** The session's model ids, preferred first; aliases resolve here. */
      models: (string | undefined)[];
      thinking?: ThinkingConfig;
      effort?: EffortLevel;
      serviceTier?: string;
    },
    stop: () => Promise<unknown>,
  ): Promise<{
    routerBinding: RouterBindingRef | null;
    model?: string;
    effort?: EffortLevel;
  }> {
    const { previous, next, model, effort } = await this.store.serializeSession(
      sessionId,
      async () => {
        const metadata = this.metadata;
        if (!metadata)
          throw new RouterUnavailable(409, "Router metadata unavailable");
        const previous = metadata.getMetadata(sessionId)?.routerBinding;
        if (session.provider === "antigravity" && (!target || !previous))
          throw new RouterUnavailable(409, ANTIGRAVITY_ROUTER_SWITCH_STORES);
        let next: RouterBindingRef | undefined;
        let model: string | undefined;
        let effort: EffortLevel | undefined;
        const install = async () => {
          await metadata.updateMetadata(sessionId, {
            routerBinding: next ?? null,
          });
          // Reject late registrations from processes starting on the old pin.
          if (previous) this.switchedAwayIds.add(previous.id);
          if (next) this.switchedInIds.add(next.id);
        };
        if (target) {
          const { id } = await this.freshConnection(target.routerId, {
            provider: session.provider,
            poolId: target.poolId,
            accountId: target.accountId,
          });
          await this.store.serializeConnection(id, async () => {
            const c = this.connections.requireConnected(this.store.byId(id));
            const info = await this.connections.info(c);
            if (
              session.provider === "antigravity" &&
              !info.capabilities.includes(ANTIGRAVITY_CONTROL)
            )
              throw new RouterUnavailable(
                409,
                "Update AAR to route Antigravity sessions.",
                "unsupported",
              );
            if (!info.capabilities.includes("pools-v1"))
              throw new RouterUnavailable(
                409,
                "Update AAR to use pools.",
                "unsupported",
              );
            if (
              session.serviceTier &&
              !info.capabilities.includes("service-tiers-v1")
            )
              throw new RouterUnavailable(
                409,
                "Update AAR to select a speed tier.",
                "unsupported",
              );
            await this.flushCancellations(c);
            const { accounts } = await routerRequest<{
              accounts: RouterAccount[];
            }>(routerEndpoint(c), "/v1/accounts", c.token);
            const account = accounts.find(
              (a) =>
                a.id === target.accountId &&
                a.provider === session.provider &&
                a.enabled,
            );
            if (!account)
              throw new RouterUnavailable(
                409,
                "That router account is disabled, removed, or no longer granted.",
                "account-unavailable",
              );
            const accountName = routerLabel(account.displayName);
            // A routed session falls back to its current pin's model.
            const candidates = [
              ...session.models,
              previous && this.store.allocations[previous.id]?.model,
            ].filter((id): id is string => !!id);
            if (!candidates.length)
              throw new RouterUnavailable(
                409,
                "YA does not know this session's model yet. Send a message first, then switch accounts.",
              );
            const { models } = await this.connectionCatalog(
              c,
              target.accountId,
            );
            const resolved = resolveRouterSessionModel(
              session.provider,
              candidates,
              models,
            );
            if (!resolved)
              throw new RouterUnavailable(
                409,
                `${accountName ?? "That account"} does not serve this session's model (${candidates[0]}).`,
              );
            model = resolved.modelId;
            effort =
              session.effort === undefined &&
              session.thinking?.type !== "disabled"
                ? resolved.embeddedEffort
                : undefined;
            const thinking = routerThinkingOption(session, effort);
            const allocation = {
              id: randomUUID(),
              connectionId: c.id,
              accountId: target.accountId,
              poolId: target.poolId,
              policy: "manual",
              requestedAccountId: target.accountId,
              provider: session.provider,
              model,
              thinking,
              ...(session.serviceTier
                ? { serviceTier: session.serviceTier }
                : {}),
              ...(session.provider === "claude" && previous?.claudeAiConnectors
                ? { claudeAiConnectors: true }
                : {}),
              token: token("aar_"),
            } satisfies Allocation;
            await this.store.saveAllocation(allocation);
            try {
              const selected = await this.preparePin(c, info, allocation);
              if (selected.accountId !== target.accountId)
                throw new RouterUnavailable(
                  409,
                  "Router returned a conflicting account pin",
                );
              this.assertServedModel(
                models,
                model,
                thinking,
                session.serviceTier,
                session.provider,
              );
              await this.commitPin(c, info, allocation, selected);
              next = this.poolBinding(c, info, allocation, selected, {
                account: accountName,
                pool: await this.poolLabel(c, target.poolId),
              });
            } catch (error) {
              // No session names this allocation yet, so whatever failed (a
              // refusal or a lost reply), cancel it rather than orphan it.
              await this.discardRefused(c, allocation);
              if (error instanceof RouterUnavailable && error.loginRequired)
                throw routerLoginRequired(accountName);
              throw error;
            }
            await install();
          });
        } else {
          await install();
        }
        return { previous, next, model, effort };
      },
    );
    try {
      await stop();
    } catch (error) {
      throw new RouterSwitchShutdownFailed(
        409,
        `The account was switched, but the old provider process did not stop (${error instanceof Error ? error.message : String(error)}). Terminate the session before sending.`,
      );
    } finally {
      if (previous) await this.retire(previous);
    }
    return { routerBinding: next ?? null, model, effort };
  }
  private readonly switchedAwayIds = new Set<string>();
  /** Pins a switch installed: never a failed fresh launch to cancel. */
  private readonly switchedInIds = new Set<string>();
  /**
   * The refusal for a process whose pin was switched away while it started,
   * checked just before the Supervisor registers it; undefined otherwise.
   */
  switchedAway(
    launch: { bindingId: string } | undefined,
  ): RouterUnavailable | undefined {
    if (launch && this.switchedAwayIds.has(launch.bindingId))
      return new RouterUnavailable(
        409,
        "This session switched router accounts while it was starting. Send the message again.",
      );
  }
  async launch(
    sessionId: string,
    provider: string,
    model: string | undefined,
    accountId?: string,
    poolId?: string,
    policy?: AgentAuthRouterPoolPolicy,
    settings?: {
      thinking?: ThinkingConfig;
      effort?: EffortLevel;
      serviceTier?: string;
      routerClaudeAiConnectors?: boolean;
      routerAllowCredits?: boolean;
      routerSessionSize?: AgentAuthRouterSessionSize;
      routerId?: string;
    },
  ): Promise<RouterLaunch | undefined> {
    if (
      settings?.routerAllowCredits !== undefined &&
      (typeof settings.routerAllowCredits !== "boolean" ||
        !poolId ||
        provider !== "codex")
    )
      throw new Error("Invalid router credit option");
    if (
      settings?.routerSessionSize !== undefined &&
      (!SESSION_SIZES.includes(settings.routerSessionSize) || !poolId)
    )
      throw new Error("Invalid router session size");
    return this.store.serializeSession(sessionId, async () => {
      const metadata = this.metadata;
      const binding = metadata?.getMetadata(sessionId)?.routerBinding;
      let existing = binding;
      // A retried creation names its selection again. When the router refused
      // the previous attempt's fresh allocation before commit, nothing ran on
      // it, so the retry allocates afresh instead of staying refused.
      if (
        existing &&
        (accountId || poolId) &&
        this.store.allocations[existing.id]?.refusedBeforeCommit
      )
        existing = undefined;
      if (!existing && !accountId && !poolId) return undefined;
      if (
        !metadata ||
        (provider !== "claude" &&
          provider !== "codex" &&
          provider !== "antigravity")
      )
        throw new RouterUnavailable(
          409,
          "Router requires a retained native Claude, Codex or Antigravity session",
        );
      if (
        existing &&
        settings?.routerId &&
        settings.routerId !== existing.routerId
      )
        throw new RouterUnavailable(409, "Session account pin cannot change");
      const selectedConnection = existing
        ? this.boundConnection(existing)
        : await this.freshConnection(settings?.routerId, {
            provider,
            poolId,
            accountId,
          });
      if (existing && !selectedConnection && this.store.connections.length)
        throw new RouterUnavailable(
          409,
          "This session lost its router binding; it cannot use a different account",
        );
      const { id } = this.connections.requireConnected(selectedConnection);
      return this.store.serializeConnection(id, async () => {
        const c = this.connections.requireConnected(this.store.byId(id));
        const info = await this.connections.info(c);
        if (
          provider === "antigravity" &&
          !info.capabilities.includes(ANTIGRAVITY_CONTROL)
        )
          throw new RouterUnavailable(
            409,
            "Update AAR to route Antigravity sessions.",
            "unsupported",
          );
        if (poolId && !info.capabilities.includes("pools-v1"))
          throw new RouterUnavailable(
            409,
            "Update AAR to use pools.",
            "unsupported",
          );
        if (
          settings?.serviceTier &&
          !info.capabilities.includes("service-tiers-v1")
        )
          throw new RouterUnavailable(
            409,
            "Update AAR to select a speed tier.",
            "unsupported",
          );
        const allowCredits =
          !existing && !!poolId && settings?.routerAllowCredits === true;
        if (allowCredits && !info.capabilities.includes(CREDITS))
          throw new RouterUnavailable(
            409,
            "Update AAR to allow Codex credits.",
            "unsupported",
          );
        // A capacity hint shapes only this creation's fresh pool admission.
        const sessionSize =
          !existing && poolId ? settings?.routerSessionSize : undefined;
        if (sessionSize && !info.capabilities.includes(SESSION_SIZE))
          throw new RouterUnavailable(
            409,
            "Update AAR to use session size hints.",
            "unsupported",
          );
        await this.flushCancellations(c);
        const allocation = existing
          ? this.store.allocations[existing.id]
          : undefined;
        if (allocation?.cancelled)
          throw new RouterUnavailable(
            409,
            "This failed launch was cancelled; create a new session. If cleanup is pending, retry failed-launch cleanup in Settings → Providers first.",
          );
        if (
          allocation &&
          (allocation.provider !== provider ||
            (accountId && allocation.accountId !== accountId) ||
            (poolId && allocation.poolId !== poolId))
        )
          throw new RouterUnavailable(409, "Session account pin cannot change");
        const selectedId = allocation?.accountId ?? accountId;
        const { accounts } = await routerRequest<{ accounts: RouterAccount[] }>(
          routerEndpoint(c),
          "/v1/accounts",
          c.token,
        );
        const accountName = (id: string | undefined) =>
          routerLabel(accounts.find((a) => a.id === id)?.displayName);
        if (
          selectedId &&
          !accounts.some(
            (a) => a.id === selectedId && a.provider === provider && a.enabled,
          )
        ) {
          const pinned = existing?.accountDisplayName;
          throw new RouterUnavailable(
            409,
            `The pinned router account${pinned ? ` (${pinned})` : ""} is disabled, removed, or no longer granted. Re-enable the same account in AAR and retry, or start a new session with an available account. This session's pin will not change.`,
            "account-unavailable",
          );
        }
        const currentName = existing && accountName(existing.accountId);
        const connectionLabel = routerConnectionLabel(c);
        if (
          existing &&
          (connectionLabel !== existing.routerLabel ||
            (currentName && currentName !== existing.accountDisplayName))
        )
          await metadata.updateMetadata(sessionId, {
            routerBinding: {
              ...existing,
              routerLabel: connectionLabel,
              accountDisplayName: currentName ?? existing.accountDisplayName,
            },
          });
        const requestedThinking = routerThinkingOption(settings);
        const allocate = async () => {
          if (!model || (!accountId && !poolId))
            throw new RouterUnavailable(
              400,
              "Choose a router account and catalog model",
            );
          const allocation: Allocation = {
            id: randomUUID(),
            connectionId: c.id,
            accountId: accountId ?? "",
            ...(poolId
              ? { poolId, policy, requestedAccountId: accountId }
              : {}),
            provider,
            model,
            thinking: requestedThinking,
            ...(settings?.serviceTier
              ? { serviceTier: settings.serviceTier }
              : {}),
            ...(provider === "claude" && settings?.routerClaudeAiConnectors
              ? { claudeAiConnectors: true }
              : {}),
            ...(allowCredits ? { allowCredits: true as const } : {}),
            ...(sessionSize ? { sessionSize } : {}),
            token: token("aar_"),
          };
          await this.store.saveAllocation(allocation);
          await metadata.updateMetadata(sessionId, {
            routerBinding: {
              id: allocation.id,
              routerId: c.routerId,
              routerLabel: connectionLabel,
              accountId: accountId ?? "",
              ...(poolId
                ? { poolId, policy }
                : { accountDisplayName: accountName(accountId) }),
              ...(allocation.claudeAiConnectors
                ? { claudeAiConnectors: true }
                : {}),
              provider,
            },
          });
          return allocation;
        };
        const initial = allocation ?? (await allocate());
        const poolName =
          existing?.poolName ??
          (initial.poolId
            ? await this.poolLabel(c, initial.poolId)
            : undefined);
        const launchAllocation = async (
          reservation: Allocation,
        ): Promise<RouterLaunch> => {
          let allocation = reservation;
          let accountModels: ModelInfo[];
          let transport: RouterTransport;
          try {
            const selected = await this.preparePin(c, info, allocation);
            const pinnedPoolId = allocation.poolId;
            if (pinnedPoolId) {
              if (
                !selected.accountId ||
                (allocation.accountId &&
                  allocation.accountId !== selected.accountId)
              )
                throw new RouterUnavailable(
                  409,
                  "Router returned a conflicting account pin",
                );
              allocation = { ...allocation, accountId: selected.accountId };
              await this.store.saveAllocation(allocation);
              await metadata.updateMetadata(sessionId, {
                routerBinding: this.poolBinding(
                  c,
                  info,
                  { ...allocation, poolId: pinnedPoolId },
                  selected,
                  {
                    account:
                      accountName(selected.accountId) ??
                      existing?.accountDisplayName,
                    pool: poolName,
                  },
                ),
              });
            }
            // The selected account's catalog also enforces settings on older AARs.
            ({ models: accountModels } = await this.connectionCatalog(
              c,
              allocation.accountId,
            ));
            this.assertServedModel(
              accountModels,
              model ?? allocation.model,
              requestedThinking,
              settings?.serviceTier,
              provider,
            );
            transport = await this.commitPin(c, info, allocation, selected);
          } catch (error) {
            // Definitive rejection of a fresh launch must not leave a usable reservation.
            // Lost replies remain recoverable through the persisted allocation identity.
            // An inherited binding is an existing pin: a rejection stays retryable.
            if (
              !existing &&
              error instanceof RouterUnavailable &&
              [400, 404, 409].includes(error.status)
            )
              await this.discardRefused(c, allocation);
            if (error instanceof RouterUnavailable && error.loginRequired)
              throw routerLoginRequired(
                accountName(allocation.accountId) ??
                  existing?.accountDisplayName,
              );
            throw error;
          }
          // Header mode needs a claude.ai login: without one Claude Code refuses
          // to start, so such a launch keeps the token-only transport instead.
          const claudeAiConnectors =
            allocation.claudeAiConnectors === true &&
            transport.authMethods.includes("aar-gateway-header") &&
            (await this.claudeAiLogin?.()) != null;
          return {
            models: accountModels,
            ...(transport.modelCatalogUrl
              ? { modelCatalogUrl: transport.modelCatalogUrl }
              : {}),
            ...(transport.supportsWebsockets
              ? { supportsWebsockets: true }
              : {}),
            ...(claudeAiConnectors ? { claudeAiConnectors } : {}),
            ...(provider === "antigravity"
              ? { profileDir: this.antigravityProfileDir }
              : {}),
            bindingId: allocation.id,
            accountId: allocation.accountId,
            baseUrl: transport.baseUrl,
            token: allocation.token,
          };
        };
        try {
          return await launchAllocation(initial);
        } catch (error) {
          if (
            existing ||
            !poolId ||
            !(error instanceof RouterPoolEvidenceChanged)
          )
            throw error;
          await this.flushCancellations(c);
          return launchAllocation(await allocate());
        }
      });
    });
  }
}
