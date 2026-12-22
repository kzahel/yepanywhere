import { chmod, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@yep-anywhere/shared";
import { AgentAuthRouter } from "../../src/services/AgentAuthRouter.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { createTestSessionMetadataService } from "./session-metadata-database.js";

/**
 * A fake AAR control socket plus a connector over it. Pass `metadata` to
 * share a session metadata service with a Supervisor under test.
 */
export const ROUTER_POLICIES = [
  { id: "manual", label: "Manual" },
  { id: "round-robin", label: "Round robin" },
  { id: "weekly-pace", label: "Weekly pace" },
];
export async function agentAuthRouterFixture(
  cleanups: (() => Promise<void>)[],
  pools = false,
  ownerManaged = false,
  mostRemaining = false,
  /** A router that lists and labels its own policies (AAR 2026-10-11). */
  policyList = false,
  sharedMetadata?: SessionMetadataService,
) {
  const root = await mkdtemp(join(tmpdir(), "yar-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const socketPath = join(root, "control.sock");
  const requests: {
    path: string;
    body: Record<string, unknown>;
    authorization?: string;
  }[] = [];
  let routerId = "fixture-router",
    revoked = false,
    failCommit = false,
    refusePairing = false,
    failCancel = false,
    rejectPrepare: string | false = false,
    commitRefusals: string[] = [],
    enabled = true,
    accountName: string | undefined,
    secondAccountModels: ModelInfo[] | undefined,
    poolName: string | undefined,
    /** Pool ids this router offers; prepare refuses others. Unset offers any. */
    offeredPools: string[] | undefined,
    offline = false,
    stalled: Promise<unknown> | undefined,
    protocol = 1,
    directAccess = true,
    overviewAccounts: unknown[] = [],
    cliModels = false,
    serviceTiers = false,
    credits = false,
    sessionSizes = false,
    creditsRequired = false,
    loginLapsed = false,
    providerOff = false,
    accountProvider = "codex",
    gatewayTokenHeader = false,
    antigravityControl = false,
    /** Set once the router advertises `binding-transport-v1`. */
    described:
      | {
          prepare: Record<string, unknown>;
          commit: Record<string, unknown> | null;
        }
      | undefined;
  /** What a described binding response reports, by binding id. */
  const bound = new Map<
    string,
    { accountId: string; provider: unknown; state: string }
  >();
  const binding = (id: string, phase: "prepare" | "commit") => {
    if (!described) return {};
    const fields = described[phase];
    if (fields === null) return null;
    return {
      id,
      routerId,
      accountId: "account",
      ...bound.get(id),
      ...fields,
    };
  };
  const server = http.createServer(async (req, res) => {
    if (offline) {
      req.socket.destroy();
      return;
    }
    if (stalled) await stalled;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    requests.push({
      path: req.url!,
      body,
      authorization: req.headers.authorization,
    });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/info")
      return res.end(
        JSON.stringify({
          protocol,
          routerId,
          inferenceOrigin: "http://127.0.0.1:8417",
          capabilities: [
            "manual-bindings",
            ...(serviceTiers ? ["service-tiers-v1"] : []),
            ...(credits ? ["credits-v1"] : []),
            ...(sessionSizes ? ["session-size-v1"] : []),
            ...(pools ? ["pools-v1"] : []),
            ...(mostRemaining
              ? ["most-remaining-v1", "admission-refresh-v1"]
              : []),
            ...(ownerManaged ? ["router-owned-pools-v1"] : []),
            ...(cliModels ? ["catalog-cli-models-v1"] : []),
            ...(gatewayTokenHeader ? ["gateway-token-header-v1"] : []),
            ...(antigravityControl ? ["antigravity-control-v1"] : []),
            ...(described ? ["binding-transport-v1"] : []),
          ],
          ...(policyList
            ? {
                supportedPolicies: ROUTER_POLICIES.map((p) => p.id),
                policies: ROUTER_POLICIES,
              }
            : {}),
        }),
      );
    if (revoked) {
      res.statusCode = 401;
      return res.end("{}");
    }
    if (req.url === "/v1/pair" && refusePairing) {
      res.statusCode = 409;
      return res.end(JSON.stringify({ error: "Pairing refused" }));
    }
    if (req.url === "/v1/catalog" && loginLapsed) {
      res.statusCode = 409;
      return res.end(
        JSON.stringify({
          error:
            "Account login expired or was cleared; sign in to this account again in AAR",
          code: "login_required",
          accountId: "account",
          loginExpiresAt: "2026-11-03T04:11:58.985Z",
        }),
      );
    }
    // AAR keeps listing the pinned account and refuses each use of its provider.
    if (providerOff && req.url?.startsWith("/v1/bindings/")) {
      res.statusCode = 409;
      return res.end(
        JSON.stringify({
          error:
            "Antigravity routing is turned off; the router owner can turn it on in AAR Settings",
          code: "provider_disabled",
          provider: "antigravity",
        }),
      );
    }
    // AAR credits-v1: the pool's only account would spend paid credits.
    if (
      req.url === "/v1/pools/prepare" &&
      creditsRequired &&
      body.allowCredits !== true
    ) {
      res.statusCode = 409;
      return res.end(
        JSON.stringify({
          error:
            "no eligible pool account: credits required; check Pools and usage",
          code: "credits_required",
          creditAccounts: [
            { accountId: "account", creditBalance: "58833.2743975000" },
          ],
        }),
      );
    }
    if (
      req.url === "/v1/pools/prepare" &&
      offeredPools &&
      !offeredPools.includes(body.poolId)
    ) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "pool not found" }));
    }
    if (req.url === "/v1/pools/prepare" && rejectPrepare !== false) {
      res.statusCode = 409;
      return res.end(JSON.stringify({ error: rejectPrepare }));
    }
    if (req.url?.endsWith("/prepare"))
      bound.set(body.id, {
        provider: body.provider,
        accountId:
          secondAccountModels && body.accountId === "account-b"
            ? "account-b"
            : "account",
        state: bound.get(body.id)?.state ?? "prepared",
      });
    if (req.url === "/v1/bindings/commit") {
      const refusal = commitRefusals.shift();
      if (refusal !== undefined) {
        res.statusCode = 409;
        return res.end(JSON.stringify({ error: refusal }));
      }
      const known = bound.get(body.id);
      if (known) known.state = "committed";
      if (described?.commit === null) return res.end("null");
    }
    if (req.url === "/v1/pools/prepare")
      return res.end(
        JSON.stringify({
          ...binding(body.id, "prepare"),
          accountId: bound.get(body.id)?.accountId,
          poolId: body.poolId,
          policy:
            secondAccountModels && body.accountId === "account-b"
              ? "manual"
              : "round-robin",
          reason: "Round robin among eligible accounts",
          observedAt: "2026-10-03T08:00:00Z",
        }),
      );
    if (
      req.url === "/v1/overview" ||
      req.url === "/v1/overview/refresh" ||
      req.url === "/v1/selection"
    )
      return res.end(
        JSON.stringify({
          accounts: overviewAccounts,
          pools: (
            offeredPools ??
            (poolName ? ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"] : [])
          ).map((id) => ({
            id,
            name: poolName ?? "Pool",
            provider: accountProvider,
          })),
          observedAt: "2026-10-03T08:00:00Z",
          quotaFreshSeconds: 120,
          ...(policyList
            ? {
                supportedPolicies: ROUTER_POLICIES.map((p) => p.id),
                policies: ROUTER_POLICIES,
              }
            : {}),
        }),
      );
    if (req.url === "/v1/disconnect") revoked = true;
    if (req.url === "/v1/bindings/commit" && failCommit) {
      failCommit = false;
      req.socket.destroy();
      return;
    }
    if (req.url === "/v1/bindings/cancel" && failCancel) {
      res.statusCode = 503;
      return res.end(
        JSON.stringify({ error: "upstream-secret-must-not-escape" }),
      );
    }
    return res.end(
      JSON.stringify({
        ...(req.url === "/v1/bindings/prepare"
          ? binding(body.id, "prepare")
          : req.url === "/v1/bindings/commit"
            ? binding(body.id, "commit")
            : {}),
        models:
          body.accountId === "account-b" && secondAccountModels
            ? secondAccountModels
            : [
                {
                  id: "fixture-model",
                  name: "Fixture",
                  ...(serviceTiers
                    ? {
                        serviceTiers: [
                          { id: "priority", name: "Fast", description: "" },
                        ],
                      }
                    : {}),
                  supportsEffort: true,
                  supportedReasoningEfforts: [
                    { reasoningEffort: "high", description: "High" },
                    { reasoningEffort: "ultra", description: "Maximum" },
                  ],
                },
              ],
        accounts: [
          {
            id: "account",
            provider: accountProvider,
            enabled,
            renewal: "manual",
            ...(directAccess ? {} : { directAccountAccess: false }),
            ...(accountName ? { displayName: accountName } : {}),
          },
          ...(secondAccountModels
            ? [
                {
                  id: "account-b",
                  displayName: "Account B",
                  provider: accountProvider,
                  enabled: true,
                  renewal: "manual",
                },
              ]
            : []),
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await chmod(socketPath, 0o600);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const metadata = sharedMetadata ?? createTestSessionMetadataService(root);
  if (!sharedMetadata) await metadata.initialize();
  const connector = new AgentAuthRouter(root, metadata);
  return {
    root,
    socketPath,
    requests,
    metadata,
    connector,
    refusePairing: (refused: boolean) => {
      refusePairing = refused;
    },
    serviceTiers: (supported = true) => {
      serviceTiers = supported;
    },
    /** Advertise credits-v1 and refuse pool admission without credit consent. */
    requireCredits: () => {
      credits = true;
      creditsRequired = true;
    },
    /** Advertise session-size-v1. */
    sessionSizes: () => {
      sessionSizes = true;
    },
    identity: (id = "replacement") => {
      routerId = id;
    },
    /** List exactly these pools in discovery and refuse to prepare others. */
    offerPools: (ids: string[]) => {
      offeredPools = ids;
    },
    /** Drop every request, as an unreachable router would. */
    offline: (unreachable = true) => {
      offline = unreachable;
    },
    /** Hold every request until `until` settles; undefined answers again. */
    stall: (until: Promise<unknown> | undefined) => {
      stalled = until;
    },
    /** Report an unsupported control protocol from `/v1/info`. */
    breakProtocol: () => {
      protocol = 2;
    },
    /** List `account` as reachable only through a pool. */
    poolOnlyAccount: (poolOnly = true) => {
      directAccess = !poolOnly;
    },
    rejectPoolPrepare: (
      reason = "no eligible pool account; refresh usage or choose Manual",
    ) => {
      rejectPrepare = reason;
    },
    acceptPoolPrepare: () => {
      rejectPrepare = false;
    },
    loseCommit: () => {
      failCommit = true;
    },
    rejectCommit: (...reasons: string[]) => {
      commitRefusals = reasons;
    },
    cancellationAvailable: (available: boolean) => {
      failCancel = !available;
    },
    disableAccount: () => {
      enabled = false;
    },
    lapseLogin: () => {
      loginLapsed = true;
    },
    turnProviderOff: (off = true) => {
      providerOff = off;
    },
    claudeAccount: () => {
      accountProvider = "claude";
    },
    antigravityAccount: (controlSupported = true) => {
      accountProvider = "antigravity";
      antigravityControl = controlSupported;
    },
    secondAccount: (models: ModelInfo[]) => {
      secondAccountModels = models;
    },
    gatewayTokenHeader: (supported = true) => {
      gatewayTokenHeader = supported;
    },
    /**
     * Advertise `binding-transport-v1` and answer prepare and commit as a
     * router that describes `transport`; `undefined` describes nothing.
     * `commit` overrides fields of the commit response alone, and `null`
     * makes that response a JSON null.
     */
    describeTransport: (
      transport?: unknown,
      commit?: Record<string, unknown> | null,
    ) => {
      const prepare = transport === undefined ? {} : { transport };
      described = {
        prepare,
        commit:
          commit === undefined
            ? prepare
            : commit === null
              ? null
              : { ...prepare, ...commit },
      };
    },
    name: (account: string, pool?: string) => {
      accountName = account;
      poolName = pool;
    },
    revoke: () => {
      revoked = true;
    },
    overviewAccounts: (accounts: unknown[], advertised: boolean) => {
      overviewAccounts = accounts;
      cliModels = advertised;
    },
  };
}

/** `agentAuthRouterFixture` bound to a test file's cleanup list. */
export function routerFixtureFor(cleanups: (() => Promise<void>)[]) {
  return (
    ...args: Parameters<typeof agentAuthRouterFixture> extends [
      unknown,
      ...infer Rest,
    ]
      ? Rest
      : never
  ) => agentAuthRouterFixture(cleanups, ...args);
}
