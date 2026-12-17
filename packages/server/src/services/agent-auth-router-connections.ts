import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  AgentAuthRouterAccount,
  AgentAuthRouterConnectionsResponse,
  AgentAuthRouterRecovery,
  AgentAuthRouterRecoveryList,
  AgentAuthRouterStatus,
} from "@yep-anywhere/shared";
import {
  routerConnectionLabel,
  routerEndpoint,
  sanitizeRouterNickname,
  type RouterConnection as Connection,
  type RouterInfo as Info,
} from "./agent-auth-router-connection.js";
import {
  defaultRouterSocket,
  routerOffline,
  routerRequest,
  RouterUnavailable,
} from "./agent-auth-router-control.js";
import {
  defaultRouterPairingName,
  HostedRouterPairing,
} from "./agent-auth-router-hosted.js";
import type { RouterStore } from "./agent-auth-router-store.js";

export class RouterConnections {
  private readonly hosted: HostedRouterPairing;

  constructor(private readonly store: RouterStore) {
    this.hosted = new HostedRouterPairing(store, (c) => this.info(c));
  }

  close(): void {
    this.hosted.close();
  }

  connected(target?: string): Connection {
    return this.requireConnected(this.store.resolveConnection(target));
  }

  requireConnected(c: Connection | undefined): Connection {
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

  summary(target?: string): AgentAuthRouterStatus {
    return this.status(this.store.resolveConnection(target), target);
  }

  summaries(): AgentAuthRouterConnectionsResponse {
    return {
      routers: this.store.connections.map((c) => this.status(c)),
      defaultRouterId: this.store.defaultRouterId,
      defaultPairingName: defaultRouterPairingName(),
    };
  }

  private status(c?: Connection, target?: string): AgentAuthRouterStatus {
    return {
      state: c?.state ?? "disconnected",
      routerId: c?.routerId ?? null,
      defaultPairingName: defaultRouterPairingName(),
      ...(c
        ? {
            id: c.id,
            label: routerConnectionLabel(c),
            ...(c.label ? { nickname: c.label } : {}),
            isDefault: c.routerId === this.store.defaultRouterId,
          }
        : this.hosted.wasPairingDropped(target)
          ? { pairingExpired: true }
          : {}),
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
      ...(c && c.kind !== "hosted"
        ? { customSocket: c.socketPath !== defaultRouterSocket() }
        : {}),
    };
  }

  updateConnection(
    target: string,
    { label, isDefault }: { label?: string | null; isDefault?: true },
  ): Promise<AgentAuthRouterStatus> {
    const c = this.store.resolveConnection(target);
    if (!c) throw new RouterUnavailable(404, "Router connection not found");
    return this.store.serializeConnection(c.id, async () => {
      const current = this.store.byId(c.id);
      if (!current)
        throw new RouterUnavailable(404, "Router connection not found");
      await this.store.saveConnection(
        label === undefined
          ? current
          : { ...current, label: sanitizeRouterNickname(label) },
        isDefault,
      );
      return this.summary(c.id);
    });
  }

  async connectHosted(
    url: string,
    name = defaultRouterPairingName(),
    label?: string,
  ) {
    return this.summary(await this.hosted.connect(url, name, label));
  }

  async pairingStatus(target?: string) {
    const c = this.hosted.target(target);
    if (!c) return this.summary(target);
    await this.hosted.check(c.id);
    return this.summary(c.id);
  }

  async cancelPairing(target?: string) {
    const c = this.hosted.target(target);
    if (!c) return this.summary(target);
    await this.hosted.cancel(c.id);
    return this.summary(c.id);
  }

  async connect(
    socketPath?: string,
    options?: { label?: string; connectionId?: string },
  ) {
    const connectionId = options?.connectionId;
    const locals = this.store.connections.filter((c) => c.kind !== "hosted");
    const requested =
      connectionId !== undefined
        ? this.store.byId(connectionId)
        : locals.length === 1
          ? locals[0]
          : undefined;
    if (
      requested?.kind === "hosted" ||
      (connectionId !== undefined && !requested)
    )
      throw new RouterUnavailable(404, "Local router connection not found");
    const path = resolve(
      socketPath ?? requested?.socketPath ?? defaultRouterSocket(),
    );
    return this.store.serializeEndpoint(path, async () => {
      const existingSocket = this.store.connections.find(
        (c) => c.kind !== "hosted" && c.socketPath === path,
      );
      const expected =
        requested &&
        (connectionId !== undefined || requested.socketPath === path)
          ? requested
          : connectionId === undefined && existingSocket?.state === "pairing"
            ? existingSocket
            : undefined;
      if (existingSocket && existingSocket.id !== expected?.id)
        throw new RouterUnavailable(
          409,
          "A connection already exists for this router socket.",
        );
      if (expected?.state === "revocation-pending")
        throw new RouterUnavailable(409, "Finish pending disconnect first");
      const probe = {
        id: "",
        token: "",
        socketPath: path,
        routerId: expected?.routerId ?? "",
        state: "pairing" as const,
      };
      const info = await this.info(probe);
      // The old single-local Change socket action reuses its credential when
      // the new path reaches the same router. A different id is a new pair.
      const previous =
        expected ??
        (requested?.routerId === info.routerId ? requested : undefined);
      const id = previous?.id ?? randomUUID();
      return this.store.serializeConnection(id, async () => {
        const current = this.store.byId(id);
        if (
          previous &&
          (!current ||
            current.kind === "hosted" ||
            current.state === "revocation-pending")
        )
          throw new RouterUnavailable(
            409,
            "Local router pairing changed. Retry the connection.",
          );
        const connection: Connection = {
          ...(current?.kind !== "hosted" ? (current ?? probe) : probe),
          id,
          token:
            current?.token ??
            `aar_ctl_${randomBytes(32).toString("base64url")}`,
          socketPath: path,
          routerId: info.routerId,
          label:
            options?.label === undefined
              ? current?.label
              : sanitizeRouterNickname(options.label),
        };
        await this.store.saveConnection(connection);
        await routerRequest(path, "/v1/pair", undefined, {
          id,
          name: "Yep Anywhere",
          tokenHash: createHash("sha256")
            .update(connection.token)
            .digest("hex"),
        });
        await this.store.saveConnection({ ...connection, state: "connected" });
        return this.summary(id);
      });
    });
  }

  async disconnect(target?: string): Promise<AgentAuthRouterStatus> {
    const selected = this.store.resolveConnection(target);
    if (!selected) return this.summary(target);
    if (selected.kind === "hosted") {
      await this.hosted.cancel(selected.id);
    } else {
      await this.store.serializeConnection(selected.id, async () => {
        const c = this.store.byId(selected.id);
        if (!c) return;
        await this.store.saveConnection({ ...c, state: "revocation-pending" });
        await this.info(c);
        try {
          await routerRequest(routerEndpoint(c), "/v1/disconnect", c.token, {});
        } catch (error) {
          if (!(error instanceof RouterUnavailable && error.status === 401))
            throw error;
        }
        await this.store.saveConnection({ ...c, state: "disconnected" });
      });
    }
    return this.summary(selected.id);
  }

  recovery(target?: string): Promise<AgentAuthRouterRecovery> {
    const c = this.store.resolveConnection(target);
    return c
      ? this.store.serializeConnection(c.id, () =>
          this.observeRecovery(this.store.byId(c.id)),
        )
      : this.observeRecovery();
  }

  async recoveryAll(): Promise<AgentAuthRouterRecoveryList> {
    const { routers, ...list } = this.summaries();
    const results = await Promise.allSettled(
      routers.map(({ id }) => this.recovery(id)),
    );
    return {
      ...list,
      routers: results.map((result, index) => {
        if (result.status === "fulfilled") return result.value;
        const issue = routerOffline();
        return {
          ...routers[index]!,
          checkedAt: new Date().toISOString(),
          reachable: false,
          pendingCancellations: 0,
          accounts: [],
          issue: { code: issue.code, message: issue.message },
        };
      }),
    };
  }

  /** An explicit observation; never pairs, revokes, or retries cleanup on read. */
  private async observeRecovery(
    c?: Connection,
  ): Promise<AgentAuthRouterRecovery> {
    const snapshot: AgentAuthRouterRecovery = {
      ...this.status(c),
      checkedAt: new Date().toISOString(),
      reachable: null,
      pendingCancellations:
        c?.state !== "disconnected"
          ? Object.values(this.store.allocations).filter(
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
      const result = await routerRequest<{
        accounts: AgentAuthRouterAccount[];
      }>(routerEndpoint(c), "/v1/accounts", c.token);
      snapshot.accounts = result.accounts;
    } catch (error) {
      const issue =
        error instanceof RouterUnavailable ? error : routerOffline();
      snapshot.reachable =
        issue.code === "unavailable" ? false : snapshot.reachable;
      snapshot.issue = { code: issue.code, message: issue.message };
    }
    return snapshot;
  }

  async info(c: Connection, timeoutMs?: number): Promise<Info> {
    const info = await routerRequest<Info>(
      routerEndpoint(c),
      "/v1/info",
      undefined,
      undefined,
      { timeoutMs },
    );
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
}
