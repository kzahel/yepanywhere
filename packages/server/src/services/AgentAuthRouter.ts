import {
  HostedRouterPairing,
  defaultRouterPairingName,
} from "./agent-auth-router-hosted.js";
import {
  routerEndpoint,
  type RouterConnection as Connection,
  type RouterInfo as Info,
} from "./agent-auth-router-connection.js";
import {
  RouterUnavailable,
  RouterSwitchShutdownFailed,
  routerLoginRequired,
  routerOffline,
  defaultRouterSocket,
  routerRequest,
} from "./agent-auth-router-control.js";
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
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  routerModelSupportsThinking,
  routerModelSupportsServiceTier,
  sanitizeRouterCliModels,
} from "@yep-anywhere/shared";
import {
  resolveRouterSessionModel,
  routerThinkingOption,
} from "@yep-anywhere/shared/agent-auth-router";
import type {
  ModelInfo,
  ThinkingConfig,
  EffortLevel,
  ThinkingOption,
  AgentAuthRouterOverview,
  AgentAuthRouterPoolInput,
  AgentAuthRouterPoolPolicy,
  AgentAuthRouterRecovery,
  AgentAuthRouterSessionSize,
  AgentAuthRouterStatus,
} from "@yep-anywhere/shared";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/SessionMetadataService.js";
import { mapClaudeCliModels } from "../sdk/providers/claude-model-catalog.js";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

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
interface Allocation {
  thinking?: ThinkingOption;
  serviceTier?: string;
  poolId?: string;
  policy?: AgentAuthRouterPoolPolicy;
  requestedAccountId?: string;
  claudeAiConnectors?: boolean;
  /** The session consented to paid Codex credits at pool admission. */
  allowCredits?: true;
  /**
   * The capacity hint this fresh pool admission was prepared with. Kept so a
   * retried prepare repeats the same request identity; never inherited.
   */
  sessionSize?: AgentAuthRouterSessionSize;
  cancelled?: boolean;
  /**
   * The router refused this fresh allocation before it was committed, so no
   * provider ever ran on its token. A retried creation may replace it.
   */
  refusedBeforeCommit?: boolean;
  cancellationAcknowledged?: boolean;
  id: string;
  connectionId: string;
  accountId: string;
  provider: "claude" | "codex" | "antigravity";
  model: string;
  token: string;
}
interface PrivateState {
  version: 1;
  connection?: Connection;
  allocations: Record<string, Allocation>;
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
  routerPoolId?: string;
  routerAccountId?: string;
  routerPolicy?: string;
  routerClaudeAiConnectors?: true;
} {
  return {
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
  const accounts = (overview as { accounts?: unknown } | null)?.accounts;
  if (!Array.isArray(accounts)) return overview;
  const supported = info.capabilities.includes("catalog-cli-models-v1");
  return {
    ...overview,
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
  private state: PrivateState;
  private readonly directory: string;
  readonly antigravityProfileDir: string;
  private readonly file: string;
  private readonly hosted: HostedRouterPairing;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    dataDir: string,
    readonly metadata?: SessionMetadataService,
    /** This computer's claude.ai login, read without inference; null without one. */
    private readonly claudeAiLogin?: () => Promise<{ email?: string } | null>,
  ) {
    this.directory = join(dataDir, "agent-auth-router");
    this.antigravityProfileDir = join(this.directory, "antigravity-home");
    this.file = join(this.directory, "private.json");
    if (existsSync(this.directory)) {
      const directory = lstatSync(this.directory);
      if (
        !directory.isDirectory() ||
        (process.platform !== "win32" &&
          (directory.mode & 0o077 || directory.uid !== process.getuid?.()))
      )
        throw new Error("Insecure router credential directory");
    }
    if (existsSync(this.file)) {
      const st = lstatSync(this.file);
      if (
        !st.isFile() ||
        (process.platform !== "win32" &&
          (st.mode & 0o077 || st.uid !== process.getuid?.()))
      )
        throw new Error("Insecure router credential store");
      this.state = JSON.parse(readFileSync(this.file, "utf8")) as PrivateState;
      if (
        this.state.version !== 1 ||
        !this.state.allocations ||
        typeof this.state.allocations !== "object"
      )
        throw new Error("Invalid router credential store");
    } else this.state = { version: 1, allocations: {} };
    this.hosted = new HostedRouterPairing({
      get: () => this.state.connection,
      save: (connection) => this.save({ ...this.state, connection }),
      info: (connection) => this.info(connection),
      observe: () => this.pairingStatus(),
    });
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => {});
    return result;
  }
  private async save(next: PrivateState): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const st = lstatSync(this.directory);
    if (
      st.isSymbolicLink() ||
      (process.platform !== "win32" &&
        (st.mode & 0o077 || st.uid !== process.getuid?.()))
    )
      throw new Error("Insecure router credential directory");
    await writeFileAtomically(this.file, JSON.stringify(next), {
      mode: 0o600,
      durable: true,
    });
    this.state = next;
  }
  async close() {
    this.hosted.close();
    await this.tail;
  }
  connectHosted(url: string, name = defaultRouterPairingName()) {
    return this.serialize(async () => {
      await this.hosted.connect(url, name);
      return this.summary();
    });
  }
  pairingStatus() {
    return this.serialize(async () => {
      await this.hosted.check();
      return this.summary();
    });
  }
  cancelPairing() {
    return this.serialize(async () => {
      await this.hosted.cancel();
      return this.summary();
    });
  }
  summary(): AgentAuthRouterStatus {
    const c = this.state.connection;
    return {
      state: c?.state ?? "disconnected",
      routerId: c?.routerId ?? null,
      defaultPairingName: defaultRouterPairingName(),
      ...(c?.pairingIssue ? { pairingIssue: c.pairingIssue } : {}),
      ...(c?.kind === "hosted"
        ? {
            connectionKind: "hosted" as const,
            host: new URL(c.origin).host,
            origin: c.origin,
            pairingName: c.name,
            ...(c.state === "pairing" && c.pairing
              ? { pairing: c.pairing }
              : {}),
            ...(c.expired ? { pairingExpired: true } : {}),
          }
        : {}),
      ...(c && c.kind !== "hosted" && c.state !== "disconnected"
        ? { customSocket: c.socketPath !== defaultRouterSocket() }
        : {}),
    };
  }
  /** An explicit observation; never pairs, revokes, or retries cleanup on read. */
  recovery(): Promise<AgentAuthRouterRecovery> {
    return this.serialize(async () => {
      const c = this.state.connection;
      const snapshot: AgentAuthRouterRecovery = {
        ...this.summary(),
        checkedAt: new Date().toISOString(),
        reachable: null,
        pendingCancellations:
          c?.state !== "disconnected"
            ? Object.values(this.state.allocations).filter(
                (a) =>
                  a.connectionId === c?.id &&
                  a.cancelled &&
                  !a.cancellationAcknowledged,
              ).length
            : 0,
        accounts: [],
      };
      if (
        !c ||
        c.state === "disconnected" ||
        (c.kind === "hosted" &&
          (c.state === "pairing" ||
            (c.state === "revocation-pending" && c.pendingApproval)))
      )
        return snapshot;
      try {
        await this.info(c);
        snapshot.reachable = true;
        const result = await routerRequest<{ accounts: RouterAccount[] }>(
          routerEndpoint(c),
          "/v1/accounts",
          c.token,
        );
        snapshot.accounts = result.accounts;
      } catch (error) {
        const issue =
          error instanceof RouterUnavailable ? error : routerOffline();
        snapshot.reachable =
          issue.code === "unavailable" ? false : snapshot.reachable;
        snapshot.issue = { code: issue.code, message: issue.message };
      }
      return snapshot;
    });
  }
  retryCancellations() {
    return this.serialize(async () => {
      const c = this.connection();
      await this.info(c);
      await this.flushCancellations(c);
      return this.summary();
    });
  }
  private connection(): Connection {
    const c = this.state.connection;
    if (c?.state !== "connected")
      throw new RouterUnavailable(
        409,
        c?.state === "revocation-pending"
          ? "Router disconnect is pending. Finish revocation in Settings → Providers. Routed sessions are blocked until it is acknowledged; existing workers may still have access."
          : "Connect the router in Settings → Providers before launching this session. A session from a disconnected pairing requires a new session; its account pin cannot move.",
        "unavailable",
      );
    return c;
  }
  private async info(c: Connection): Promise<Info> {
    const info = await routerRequest<Info>(routerEndpoint(c), "/v1/info");
    if (c.routerId && info.routerId !== c.routerId)
      throw new RouterUnavailable(
        409,
        "Router identity changed. Restore the original AAR state and connection; this pairing and its sessions cannot move to another router.",
        "identity-mismatch",
      );
    if (
      info.protocol !== 1 ||
      !Array.isArray(info.capabilities) ||
      !info.capabilities.includes("manual-bindings") ||
      typeof info.routerId !== "string" ||
      !info.routerId ||
      info.routerId.length > 200
    )
      throw new RouterUnavailable(
        409,
        "Router protocol mismatch. Run an AAR version supporting manual bindings (protocol 1), then retry.",
        "protocol-mismatch",
      );
    if (c.kind === "hosted" && !info.capabilities.includes("remote-pairing-v1"))
      throw new RouterUnavailable(
        409,
        "This router does not support hosted pairing. Update AAR and enable its public listener.",
        "unsupported",
      );
    let origin: URL;
    try {
      origin = new URL(info.inferenceOrigin);
    } catch {
      throw new RouterUnavailable(
        409,
        "Router returned an invalid inference endpoint.",
        "protocol-mismatch",
      );
    }
    if (
      (c.kind === "hosted"
        ? origin.protocol !== "https:" || origin.origin !== c.origin
        : origin.protocol !== "http:" ||
          !["127.0.0.1", "[::1]"].includes(origin.hostname)) ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash
    )
      throw new RouterUnavailable(
        409,
        c.kind === "hosted"
          ? "Router inference endpoint must use the configured HTTPS origin."
          : "Router inference endpoint must be loopback. Fix the AAR listener and retry.",
        "protocol-mismatch",
      );
    return { ...info, inferenceOrigin: origin.origin };
  }
  connect(socketPath?: string) {
    return this.serialize(async () => {
      const previous = this.state.connection;
      if (previous?.state === "revocation-pending")
        throw new RouterUnavailable(409, "Finish pending disconnect first");
      if (previous?.kind === "hosted" && previous.state !== "disconnected")
        throw new RouterUnavailable(
          409,
          "Disconnect the hosted router before connecting a local router",
        );
      const keep =
        previous &&
        previous.kind !== "hosted" &&
        previous.state !== "disconnected";
      const path = resolve(
        socketPath ?? (keep ? previous.socketPath : defaultRouterSocket()),
      );
      const info = await this.info({
        socketPath: path,
        routerId: keep ? previous.routerId : "",
        id: "",
        token: "",
        state: "pairing",
      });
      const connection: Connection = keep
        ? { ...previous, socketPath: path }
        : {
            id: randomUUID(),
            token: token("aar_ctl_"),
            socketPath: path,
            routerId: info.routerId,
            state: "pairing",
          };
      await this.save({ ...this.state, connection });
      await routerRequest(path, "/v1/pair", undefined, {
        id: connection.id,
        name: "Yep Anywhere",
        tokenHash: hash(connection.token),
      });
      await this.save({
        ...this.state,
        connection: { ...connection, state: "connected" },
      });
      return this.summary();
    });
  }
  disconnect() {
    return this.serialize(async () => {
      const c = this.state.connection;
      if (!c || c.state === "disconnected") return this.summary();
      if (c.kind === "hosted") {
        await this.hosted.cancel();
        return this.summary();
      }
      await this.save({
        ...this.state,
        connection: { ...c, state: "revocation-pending" },
      });
      await this.info(c);
      try {
        await routerRequest(routerEndpoint(c), "/v1/disconnect", c.token, {});
      } catch (error) {
        if (!(error instanceof RouterUnavailable && error.status === 401))
          throw error;
      }
      await this.save({
        ...this.state,
        connection: { ...c, state: "disconnected" },
      });
      return this.summary();
    });
  }
  async accounts(): Promise<{ accounts: RouterAccount[] }> {
    const c = this.connection();
    await this.info(c);
    return routerRequest(routerEndpoint(c), "/v1/accounts", c.token);
  }
  async catalog(accountId: string): Promise<{ models: RouterModel[] }> {
    const c = this.connection();
    await this.info(c);
    return routerRequest(routerEndpoint(c), "/v1/catalog", c.token, {
      accountId,
    });
  }
  async quotas(accountId: string): Promise<unknown> {
    const c = this.connection();
    await this.info(c);
    return routerRequest(routerEndpoint(c), "/v1/quotas", c.token, {
      accountId,
    });
  }
  private async flushCancellations(c: Connection): Promise<void> {
    for (const allocation of Object.values(this.state.allocations)) {
      if (
        allocation.connectionId !== c.id ||
        !allocation.cancelled ||
        allocation.cancellationAcknowledged
      )
        continue;
      await routerRequest(routerEndpoint(c), "/v1/bindings/cancel", c.token, {
        id: allocation.id,
      });
      await this.save({
        ...this.state,
        allocations: {
          ...this.state.allocations,
          [allocation.id]: { ...allocation, cancellationAcknowledged: true },
        },
      });
    }
  }
  poolOperation<T>(path: string, body: object): Promise<T> {
    return this.serialize(async () => {
      const c = this.connection();
      const info = await this.info(c);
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
  async supportsServiceTierSelection(): Promise<boolean> {
    const c = this.state.connection;
    if (c?.state !== "connected") return false;
    try {
      return (await this.info(c)).capabilities.includes("service-tiers-v1");
    } catch (error) {
      if (error instanceof RouterUnavailable) return false;
      throw error;
    }
  }
  async selection(provider: unknown): Promise<AgentAuthRouterOverview | null> {
    if (
      provider !== "claude" &&
      provider !== "codex" &&
      provider !== "antigravity"
    )
      throw new RouterUnavailable(400, "Invalid router provider");
    if (this.summary().state === "disconnected") return null;
    const c = this.connection();
    const key = `${c.id}:${provider}`;
    let job = this.discoveryJobs.get(key);
    if (!job) {
      job = (async () => {
        const info = await this.info(c);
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
        if (this.connection().id !== c.id)
          throw new RouterUnavailable(409, "Router connection changed");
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
      })().finally(() => this.discoveryJobs.delete(key));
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
  ): Promise<AgentAuthRouterOverview> {
    return this.poolOperation("/v1/overview", body);
  }
  refreshOverview(body: {
    accountId: string;
    poolId?: string;
    model?: string;
  }): Promise<AgentAuthRouterOverview> {
    return this.poolOperation("/v1/overview/refresh", body);
  }
  savePool(body: AgentAuthRouterPoolInput): Promise<unknown> {
    return this.poolOperation("/v1/pools/save", body);
  }
  removePool(body: { id: string; revision: number }): Promise<unknown> {
    return this.poolOperation("/v1/pools/remove", body);
  }
  /** Failed fresh launches never leave a usable credential intentionally retained. */
  cancel(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const ref = this.metadata?.getMetadata(sessionId)?.routerBinding;
      const allocation = ref && this.state.allocations[ref.id];
      if (!allocation || this.switchedInIds.has(allocation.id)) return;
      await this.save({
        ...this.state,
        allocations: {
          ...this.state.allocations,
          [allocation.id]: { ...allocation, cancelled: true },
        },
      });
      const c = this.connection();
      await this.info(c);
      await this.flushCancellations(c);
    });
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
    const c = this.connection();
    const source = this.state.allocations[binding.id];
    if (
      !source ||
      source.cancelled ||
      !source.accountId ||
      source.connectionId !== c.id ||
      binding.routerId !== c.routerId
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
    return this.serialize(async () => {
      if (!this.metadata)
        throw new RouterUnavailable(409, "Router metadata unavailable");
      const parent = this.metadata.getMetadata(parentSessionId)?.routerBinding;
      if (!parent) return;
      const id = randomUUID();
      await this.metadata.updateMetadata(childSessionId, {
        routerBinding: {
          id,
          routerId: parent.routerId,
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
      const { c, source } = this.inheritable(parent);
      await this.save({
        ...this.state,
        allocations: {
          ...this.state.allocations,
          [id]: {
            id,
            connectionId: c.id,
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
              this.metadata.getMetadata(childSessionId)?.effectiveLaunchSettings
                ?.serviceTier ?? undefined,
            ...(source.claudeAiConnectors ? { claudeAiConnectors: true } : {}),
            token: token("aar_"),
          },
        },
      });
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
    const allocation = this.state.allocations[binding.id];
    const c = this.connection();
    if (
      !allocation ||
      allocation.connectionId !== c.id ||
      binding.routerId !== c.routerId
    )
      throw new RouterUnavailable(409, "Session router binding unavailable");
    const info = await this.info(c);
    if (
      settings?.serviceTier &&
      !info.capabilities.includes("service-tiers-v1")
    )
      throw new RouterUnavailable(
        409,
        "Update AAR to select a speed tier.",
        "unsupported",
      );
    await this.servedCatalog(
      binding.accountId,
      model ?? allocation.model,
      routerThinkingOption(settings),
      settings?.serviceTier,
      binding.provider,
    );
  }
  /** The account's catalog, refusing a model, thinking or tier it cannot serve. */
  private async servedCatalog(
    accountId: string,
    model: string,
    thinking: ThinkingOption,
    serviceTier: string | undefined,
    provider: string,
  ): Promise<ModelInfo[]> {
    const { models } = await this.catalog(accountId);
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
    return models;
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
  /** The session record of a prepared pool pin. */
  private async poolBinding(
    c: Connection,
    info: Info,
    allocation: Allocation & { poolId: string },
    selected: PreparedPin,
    names: { account?: string; pool?: string },
  ): Promise<RouterBindingRef> {
    return {
      id: allocation.id,
      routerId: c.routerId,
      accountId: selected.accountId,
      accountDisplayName: names.account,
      provider: allocation.provider,
      poolId: allocation.poolId,
      poolName: names.pool ?? (await this.poolLabel(c, allocation.poolId)),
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
    await this.save({
      ...this.state,
      allocations: {
        ...this.state.allocations,
        [allocation.id]: {
          ...allocation,
          cancelled: true,
          refusedBeforeCommit: true,
        },
      },
    });
    try {
      await this.flushCancellations(c);
    } catch {
      /* Durable cleanup remains available in Settings. */
    }
  }
  /** Cancel a replaced allocation; failed cleanup stays retryable in Settings. */
  private retire(id: string): Promise<void> {
    return this.serialize(async () => {
      const allocation = this.state.allocations[id];
      if (!allocation || allocation.cancelled) return;
      await this.save({
        ...this.state,
        allocations: {
          ...this.state.allocations,
          [id]: { ...allocation, cancelled: true },
        },
      });
      try {
        const c = this.connection();
        await this.info(c);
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
    target: { poolId: string; accountId: string } | null,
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
    const { previous, next, model, effort } = await this.serialize(async () => {
      const metadata = this.metadata;
      if (!metadata)
        throw new RouterUnavailable(409, "Router metadata unavailable");
      const previous = metadata.getMetadata(sessionId)?.routerBinding;
      if (session.provider === "antigravity" && (!target || !previous))
        throw new RouterUnavailable(409, ANTIGRAVITY_ROUTER_SWITCH_STORES);
      let next: RouterBindingRef | undefined;
      let model: string | undefined;
      let effort: EffortLevel | undefined;
      if (target) {
        const c = this.connection(),
          info = await this.info(c);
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
          previous && this.state.allocations[previous.id]?.model,
        ].filter((id): id is string => !!id);
        if (!candidates.length)
          throw new RouterUnavailable(
            409,
            "YA does not know this session's model yet. Send a message first, then switch accounts.",
          );
        const { models } = await this.catalog(target.accountId);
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
          session.effort === undefined && session.thinking?.type !== "disabled"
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
          ...(session.serviceTier ? { serviceTier: session.serviceTier } : {}),
          ...(session.provider === "claude" && previous?.claudeAiConnectors
            ? { claudeAiConnectors: true }
            : {}),
          token: token("aar_"),
        } satisfies Allocation;
        await this.save({
          ...this.state,
          allocations: {
            ...this.state.allocations,
            [allocation.id]: allocation,
          },
        });
        try {
          const selected = await this.preparePin(c, info, allocation);
          if (selected.accountId !== target.accountId)
            throw new RouterUnavailable(
              409,
              "Router returned a conflicting account pin",
            );
          await this.servedCatalog(
            target.accountId,
            model,
            thinking,
            session.serviceTier,
            session.provider,
          );
          // A pin that could not launch must not replace one that is running.
          this.bindingTransport(
            info,
            c,
            allocation,
            "prepared-or-committed",
            selected,
          );
          this.bindingTransport(
            info,
            c,
            allocation,
            "committed",
            await routerRequest<unknown>(
              routerEndpoint(c),
              "/v1/bindings/commit",
              c.token,
              { id: allocation.id },
            ),
          );
          next = await this.poolBinding(c, info, allocation, selected, {
            account: accountName,
          });
        } catch (error) {
          // No session names this allocation yet, so whatever failed (a
          // refusal or a lost reply), cancel it rather than orphan it.
          await this.discardRefused(c, allocation);
          if (error instanceof RouterUnavailable && error.loginRequired)
            throw routerLoginRequired(accountName);
          throw error;
        }
      }
      await metadata.updateMetadata(sessionId, { routerBinding: next ?? null });
      // Synchronously with the save: a process that started on the old pin
      // and registers after `stop` is refused at registration.
      if (previous) this.switchedAwayIds.add(previous.id);
      if (next) this.switchedInIds.add(next.id);
      return { previous, next, model, effort };
    });
    try {
      await stop();
    } catch (error) {
      throw new RouterSwitchShutdownFailed(
        409,
        `The account was switched, but the old provider process did not stop (${error instanceof Error ? error.message : String(error)}). Terminate the session before sending.`,
      );
    } finally {
      if (previous) await this.retire(previous.id);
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
    return this.serialize(async () => {
      let existing = this.metadata?.getMetadata(sessionId)?.routerBinding;
      // A retried creation names its selection again. When the router refused
      // the previous attempt's fresh allocation before commit, nothing ran on
      // it, so the retry allocates afresh instead of staying refused.
      if (
        existing &&
        (accountId || poolId) &&
        this.state.allocations[existing.id]?.refusedBeforeCommit
      )
        existing = undefined;
      if (!existing && !accountId && !poolId) return undefined;
      if (
        !this.metadata ||
        (provider !== "claude" &&
          provider !== "codex" &&
          provider !== "antigravity")
      )
        throw new RouterUnavailable(
          409,
          "Router requires a retained native Claude, Codex or Antigravity session",
        );
      const c = this.connection(),
        info = await this.info(c);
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
      let allocation = existing
        ? this.state.allocations[existing.id]
        : undefined;
      if (
        existing &&
        (!allocation ||
          allocation.connectionId !== c.id ||
          existing.routerId !== c.routerId)
      )
        throw new RouterUnavailable(
          409,
          "This session lost its router binding; it cannot use a different account",
        );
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
      // A rename in AAR reaches the saved label whenever the pin resumes.
      const currentName = existing && accountName(existing.accountId);
      if (
        existing &&
        currentName &&
        currentName !== existing.accountDisplayName
      )
        await this.metadata.updateMetadata(sessionId, {
          routerBinding: { ...existing, accountDisplayName: currentName },
        });
      const requestedThinking = routerThinkingOption(settings);
      if (!allocation) {
        if (!model || (!accountId && !poolId))
          throw new RouterUnavailable(
            400,
            "Choose a router account and catalog model",
          );
        allocation = {
          id: randomUUID(),
          connectionId: c.id,
          accountId: accountId ?? "",
          ...(poolId ? { poolId, policy, requestedAccountId: accountId } : {}),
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
        await this.save({
          ...this.state,
          allocations: {
            ...this.state.allocations,
            [allocation.id]: allocation,
          },
        });
        await this.metadata.updateMetadata(sessionId, {
          routerBinding: {
            id: allocation.id,
            routerId: c.routerId,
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
      }
      let accountModels: ModelInfo[] = [];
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
          await this.save({
            ...this.state,
            allocations: {
              ...this.state.allocations,
              [allocation.id]: allocation,
            },
          });
          await this.metadata.updateMetadata(sessionId, {
            routerBinding: await this.poolBinding(
              c,
              info,
              { ...allocation, poolId: pinnedPoolId },
              selected,
              {
                account:
                  accountName(selected.accountId) ??
                  existing?.accountDisplayName,
                pool: existing?.poolName,
              },
            ),
          });
        }
        accountModels = await this.servedCatalog(
          allocation.accountId,
          model ?? allocation.model,
          requestedThinking,
          settings?.serviceTier,
          provider,
        );
        // An unusable transport is refused before commit, while a fresh
        // reservation has not yet taken its turn in the pool.
        this.bindingTransport(
          info,
          c,
          allocation,
          "prepared-or-committed",
          selected,
        );
        transport = this.bindingTransport(
          info,
          c,
          allocation,
          "committed",
          await routerRequest<unknown>(
            routerEndpoint(c),
            "/v1/bindings/commit",
            c.token,
            { id: allocation.id },
          ),
        );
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
            accountName(allocation.accountId) ?? existing?.accountDisplayName,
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
        ...(transport.supportsWebsockets ? { supportsWebsockets: true } : {}),
        ...(claudeAiConnectors ? { claudeAiConnectors } : {}),
        ...(provider === "antigravity"
          ? { profileDir: this.antigravityProfileDir }
          : {}),
        bindingId: allocation.id,
        accountId: allocation.accountId,
        baseUrl: transport.baseUrl,
        token: allocation.token,
      };
    });
  }
}
