import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  sanitizeRouterNickname,
  type RouterConnection,
  type RouterInfo,
  type RouterPairing,
} from "./agent-auth-router-connection.js";
import type { RouterStore } from "./agent-auth-router-store.js";
import {
  hostedRouterOrigin,
  RouterUnavailable,
  routerRequest,
} from "./agent-auth-router-control.js";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";

type HostedConnection = Extract<RouterConnection, { kind: "hosted" }>;
const MAX_DROPPED_PAIRINGS = 32;
export const defaultRouterPairingName = () => `Yep Anywhere on ${hostname()}`;

export class HostedRouterPairing {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  private readonly droppedPairings = new Set<string>();
  private legacyPairingDropped = false;

  constructor(
    private readonly store: RouterStore,
    private readonly info: (
      connection: RouterConnection,
    ) => Promise<RouterInfo>,
  ) {
    for (const c of store.connections) this.schedule(c.id);
  }

  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private schedule(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const c = this.store.byId(id);
    if (
      this.closed ||
      c?.kind !== "hosted" ||
      !(
        c.state === "pairing" ||
        (c.state === "revocation-pending" && c.pendingApproval)
      ) ||
      c.expired
    )
      return;
    const timer = runOutsideRequestContext(() =>
      setTimeout(
        () => {
          this.timers.delete(id);
          void this.check(id).catch(() => {});
        },
        (c.pairing?.interval ?? 5) * 1000,
      ),
    );
    this.timers.set(id, timer);
    timer.unref();
  }

  wasPairingDropped(target?: string): boolean {
    return target === undefined
      ? this.legacyPairingDropped
      : this.droppedPairings.has(target);
  }

  target(target?: string): HostedConnection | undefined {
    if (target !== undefined) {
      const c = this.store.resolveConnection(target);
      return c?.kind === "hosted" ? c : undefined;
    }
    const pending = this.store.connections.filter(
      (c): c is HostedConnection =>
        c.kind === "hosted" && c.state !== "connected",
    );
    if (pending.length === 1) return pending[0];
    if (pending.length > 1) return undefined;
    const primary = this.store.resolveConnection(
      this.store.defaultRouterId ?? undefined,
    );
    return this.store.defaultRouterId !== null && primary?.kind === "hosted"
      ? primary
      : undefined;
  }

  async connect(url: string, name: string, nickname?: string): Promise<string> {
    const origin = hostedRouterOrigin(url);
    const pairingName = name.trim();
    if (
      !pairingName ||
      pairingName.length > 120 ||
      [...pairingName].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    )
      throw new RouterUnavailable(
        400,
        "Enter a name of 1–120 characters",
        "operation-rejected",
      );
    return this.store.serializeEndpoint(origin, async () => {
      const previous = this.store.connections.find(
        (c) => c.kind === "hosted" && c.origin === origin,
      );
      if (previous) {
        const reused = await this.store.serializeConnection(
          previous.id,
          async () => {
            let c = this.store.byId(previous.id);
            if (c?.kind !== "hosted") return false;
            if (c.state === "revocation-pending")
              throw new RouterUnavailable(
                409,
                "Disconnect the current pairing before trying again.",
              );
            if (c.state === "connected")
              throw new RouterUnavailable(
                409,
                "A connection already exists for this hosted router.",
              );
            try {
              if (
                c.expired ||
                (c.pairing && Date.parse(c.pairing.expiresAt) <= Date.now())
              ) {
                await this.observe(c);
                c = this.store.byId(c.id);
                if (c?.kind !== "hosted") return false;
                if (c.state === "connected") return true;
              }
              const next = {
                ...c,
                name: pairingName,
                label:
                  nickname === undefined
                    ? c.label
                    : sanitizeRouterNickname(nickname),
              };
              if (next.name !== c.name || next.label !== c.label)
                await this.store.saveConnection(next);
              await this.prepare(next);
              return true;
            } finally {
              this.schedule(previous.id);
            }
          },
        );
        if (reused) return previous.id;
      }

      const connection: HostedConnection = {
        kind: "hosted",
        origin,
        name: pairingName,
        label: sanitizeRouterNickname(nickname),
        id: randomUUID(),
        token: `aar_ctl_${randomBytes(32).toString("base64url")}`,
        routerId: "",
        state: "pairing",
        startedAt: Date.now(),
        pendingApproval: true,
      };
      const info = await this.info(connection);
      connection.routerId = info.routerId;
      return this.store.serializeConnection(connection.id, async () => {
        // The store checks duplicate identities before any credential is sent.
        await this.store.saveConnection(connection);
        this.legacyPairingDropped = false;
        try {
          await this.prepare(connection);
          return connection.id;
        } finally {
          this.schedule(connection.id);
        }
      });
    });
  }
  private async prepare(c: HostedConnection) {
    await this.info(c);
    const result = await routerRequest<Record<string, unknown>>(
      { origin: c.origin },
      "/v1/pair",
      undefined,
      {
        id: c.id,
        name: c.name,
        tokenHash: createHash("sha256").update(c.token).digest("hex"),
      },
    );
    if (result.state === "active") {
      await this.store.saveConnection({
        ...c,
        state: "connected",
        pairing: undefined,
        pendingApproval: undefined,
        expired: undefined,
        pairingIssue: undefined,
      });
      return;
    }
    let verification: URL;
    try {
      verification = new URL(String(result.verificationUri));
    } catch {
      throw new RouterUnavailable(
        502,
        "Invalid router pairing response",
        "protocol-mismatch",
      );
    }
    const expiry = Date.parse(String(result.expiresAt));
    if (
      result.state !== "pending" ||
      typeof result.userCode !== "string" ||
      !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(result.userCode) ||
      verification.origin !== c.origin ||
      verification.username ||
      verification.password ||
      verification.search ||
      verification.pathname !== "/" ||
      verification.hash !== "#pair" ||
      !Number.isFinite(expiry) ||
      expiry > Date.now() + 15 * 60_000 ||
      expiry <= Date.now() ||
      typeof result.interval !== "number" ||
      !Number.isFinite(result.interval) ||
      result.interval < 1 ||
      result.interval > 60
    )
      throw new RouterUnavailable(
        502,
        "Invalid router pairing response",
        "protocol-mismatch",
      );
    const pairing: RouterPairing = {
      userCode: result.userCode,
      verificationUri: verification.href,
      expiresAt: new Date(expiry).toISOString(),
      interval: result.interval,
    };
    await this.store.saveConnection({
      ...c,
      pairing,
      expired: undefined,
      pairingIssue: undefined,
    });
  }

  check(target?: string): Promise<void> {
    const c = this.target(target);
    return c
      ? this.run(c.id, (current) => this.observe(current))
      : Promise.resolve();
  }

  private async observe(c: HostedConnection): Promise<void> {
    if (c.state === "connected") return;
    try {
      await this.info(c);
      if (!c.pairing && c.state === "pairing") return await this.prepare(c);
      const result = await routerRequest<{ state: string; routerId?: string }>(
        { origin: c.origin },
        "/v1/pair/status",
        c.token,
      );
      if (
        result.state !== "active" ||
        (result.routerId && result.routerId !== c.routerId)
      )
        throw new RouterUnavailable(
          409,
          "Router pairing identity changed",
          "identity-mismatch",
        );
      if (c.state === "revocation-pending") {
        await routerRequest(
          { origin: c.origin },
          "/v1/disconnect",
          c.token,
          {},
        );
        await this.store.saveConnection({
          ...c,
          state: "disconnected",
          pairing: undefined,
          pendingApproval: undefined,
          expired: undefined,
          pairingIssue: undefined,
        });
      } else
        await this.store.saveConnection({
          ...c,
          state: "connected",
          pairing: undefined,
          pendingApproval: undefined,
          expired: undefined,
          pairingIssue: undefined,
        });
    } catch (error) {
      if (error instanceof RouterUnavailable && error.status === 401) {
        await this.store.saveConnection({
          ...c,
          state: "disconnected",
          pendingApproval: undefined,
          pairingIssue: undefined,
        });
        if (c.state === "pairing" && c.pendingApproval) {
          this.legacyPairingDropped = true;
          this.droppedPairings.add(c.id);
          if (this.droppedPairings.size > MAX_DROPPED_PAIRINGS) {
            const oldest = this.droppedPairings.values().next().value;
            if (oldest !== undefined) this.droppedPairings.delete(oldest);
          }
        }
      } else if (
        error instanceof RouterUnavailable &&
        error.code === "pairing-pending"
      ) {
        if (c.pairing && Date.parse(c.pairing.expiresAt) <= Date.now())
          await this.store.saveConnection({
            ...c,
            expired: true,
            pairingIssue: undefined,
          });
        else if (c.pairingIssue)
          await this.store.saveConnection({ ...c, pairingIssue: undefined });
      } else {
        const expired =
          Date.now() >=
          (c.pairing
            ? Date.parse(c.pairing.expiresAt)
            : (c.startedAt ?? 0) + 10 * 60_000);
        await this.store.saveConnection({
          ...c,
          expired: expired || c.expired,
          pairingIssue:
            error instanceof RouterUnavailable
              ? { code: error.code, message: error.message }
              : {
                  code: "unavailable",
                  message:
                    "Can't reach the router. Retry in Settings → Providers.",
                },
        });
        throw error;
      }
    }
  }

  cancel(target?: string): Promise<void> {
    const c = this.target(target);
    if (!c) return Promise.resolve();
    return this.run(c.id, async (current) => {
      const pending = { ...current, state: "revocation-pending" as const };
      await this.store.saveConnection(pending);
      await this.observe(pending);
    });
  }

  private run(
    id: string,
    operation: (c: HostedConnection) => Promise<void>,
  ): Promise<void> {
    return this.store.serializeConnection(id, async () => {
      const c = this.store.byId(id);
      if (this.closed || c?.kind !== "hosted") return;
      try {
        await operation(c);
      } finally {
        this.schedule(id);
      }
    });
  }
}
