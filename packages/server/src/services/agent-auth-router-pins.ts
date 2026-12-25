/**
 * A session's pin on one router account: reserving it in AAR, committing it,
 * and the record the session keeps of it.
 */
import { createHash } from "node:crypto";
import {
  routerModelSupportsServiceTier,
  routerModelSupportsThinking,
} from "@yep-anywhere/shared";
import type {
  AgentAuthRouterPoolPolicy,
  EffortLevel,
  ModelInfo,
  ThinkingConfig,
  ThinkingOption,
} from "@yep-anywhere/shared";
import { resolveRouterSessionModel } from "@yep-anywhere/shared/agent-auth-router";
import type { SessionMetadata } from "../metadata/SessionMetadataService.js";
import {
  routerConnectionLabel,
  routerEndpoint,
  type RouterConnection as Connection,
  type RouterInfo as Info,
} from "./agent-auth-router-connection.js";
import {
  RouterUnavailable,
  routerRequest,
} from "./agent-auth-router-control.js";
import type { Allocation } from "./agent-auth-router-store.js";
import {
  type RouterTransport,
  routerTransport,
} from "./agent-auth-router-transport.js";

/** AAR's answer to a prepare: the account a pool picked, and why. */
export interface PreparedPin {
  accountId: string;
  poolId?: string;
  policy?: AgentAuthRouterPoolPolicy;
  reason?: string;
  observedAt?: string;
}

const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/**
 * Account and pool names are display labels the session keeps after AAR is
 * down or the account is gone, so recovery can name what to re-enable.
 */
export function routerLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip them
  const label = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return label ? label.slice(0, 80) : undefined;
}

export function assertServedModel(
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

/** The model ids an account switch may keep, preferred first. */
export function switchModelCandidates(
  models: readonly (string | undefined)[],
): string[] {
  const candidates = models.filter((id): id is string => !!id);
  if (!candidates.length)
    throw new RouterUnavailable(
      409,
      "YA does not know this session's model yet. Send a message first, then switch accounts.",
    );
  return candidates;
}

/** The session's model as the account a switch moves it to names it. */
export function resolveSwitchModel(
  session: {
    provider: Allocation["provider"];
    thinking?: ThinkingConfig;
    effort?: EffortLevel;
  },
  candidates: string[],
  models: ModelInfo[],
  accountName: string | undefined,
): { model: string; effort?: EffortLevel } {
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
  return {
    model: resolved.modelId,
    effort:
      session.effort === undefined && session.thinking?.type !== "disabled"
        ? resolved.embeddedEffort
        : undefined,
  };
}

/** The checked transport on a binding response. */
function bindingTransport(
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
export function preparePin(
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
export async function commitPin(
  c: Connection,
  info: Info,
  allocation: Allocation,
  selected: PreparedPin,
): Promise<RouterTransport> {
  // Refuse an unusable transport before the reservation takes a pool turn.
  bindingTransport(info, c, allocation, "prepared-or-committed", selected);
  const response = await routerRequest<unknown>(
    routerEndpoint(c),
    "/v1/bindings/commit",
    c.token,
    { id: allocation.id },
  );
  return bindingTransport(info, c, allocation, "committed", response);
}
/** The session record of a prepared pool pin. */
export function poolBinding(
  c: Connection,
  info: Info,
  allocation: Allocation & { poolId: string },
  selected: PreparedPin,
  names: { account?: string; pool?: string },
): NonNullable<SessionMetadata["routerBinding"]> {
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
