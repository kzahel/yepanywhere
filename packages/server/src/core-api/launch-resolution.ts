import {
  effortOfThinkingOption,
  type LaunchModelNames,
  type NewSessionDefaults,
  type ProviderName,
  type ProviderSessionDefaults,
} from "@yep-anywhere/shared";
import { CoreApiError } from "./errors.js";
import { supportsAarRouting, launchProvider } from "./selection-contracts.js";

/**
 * Completes a createSession body that leaves its harness, model or settings
 * out, or names a model by a short name. A body that names its provider and an
 * exact model passes through unchanged unless a boss session sent it.
 * Contract: topics/http-api-v0.md#what-a-launch-can-leave-out.
 */

export interface LaunchDefaults {
  /** What the New Session form starts with. */
  newSession?: NewSessionDefaults;
  /** Set when the caller is a boss session: its own choices, if any. */
  boss?: { workers?: NewSessionDefaults };
  /** The caller's own harness, whose routing a launch inherits. */
  callerProvider?: string;
  /** The operator's short names, ahead of the harness catalogs. */
  modelNames?: LaunchModelNames;
}

type LaunchBody = Record<string, unknown>;
interface CatalogModel {
  id: string;
  resolvedModel?: string;
  supportedEffortLevels?: readonly string[];
  supportedReasoningEfforts?: readonly { reasoningEffort: string }[];
}
type Catalog = (
  provider: ProviderName,
) => Promise<readonly CatalogModel[] | undefined>;

/** A vendor's models run in its own harness unless the caller says otherwise. */
const FIRST_PARTY = [
  ["claude", "claude-"],
  ["codex", "gpt-"],
  ["antigravity", "gemini-"],
  ["grok", "grok-"],
] as const;

const ROUTER_FIELDS = [
  "routerId",
  "routerPoolId",
  "routerAccountId",
  "routerPolicy",
  "routerClaudeAiConnectors",
] as const;

const isRouted = (body: LaunchBody) =>
  ROUTER_FIELDS.some((field) => body[field] !== undefined);

const invalid = (message: string) =>
  new CoreApiError("invalid_request", message, 400);

const savedName = (names: LaunchModelNames | undefined, name: string) =>
  names && Object.hasOwn(names, name) ? names[name] : undefined;

/** `sol` for `gpt-6.2-sol`; catalogs list the newest first. */
function byShortName(
  models: readonly CatalogModel[] | undefined,
  name: string,
) {
  return models?.find(({ id }) => id.toLowerCase().split(/[-.]/).includes(name))
    ?.id;
}

const isExact = (models: readonly CatalogModel[] | undefined, model: string) =>
  models?.some(({ id, resolvedModel }) =>
    [id, resolvedModel].includes(model),
  ) === true;

async function resolveName(
  asked: string,
  enabled: readonly ProviderName[],
  names: LaunchModelNames | undefined,
  catalog: Catalog,
): Promise<{ provider: ProviderName; model?: string }> {
  const name = asked.toLowerCase();
  const saved = savedName(names, name);
  if (saved) return saved;
  const harness = enabled.find((provider) => provider === name);
  if (harness) return { provider: harness };
  const family = FIRST_PARTY.find(([, prefix]) => name.startsWith(prefix));
  if (family && enabled.includes(family[0]))
    return { provider: family[0], model: asked };
  const known: string[] = Object.keys(names ?? {});
  const firstParty = FIRST_PARTY.map(([provider]) => provider).filter(
    (provider) => enabled.includes(provider),
  );
  for (const provider of firstParty) {
    const models = await catalog(provider);
    const model = isExact(models, asked) ? asked : byShortName(models, name);
    if (model) return { provider, model };
    known.push(...(models ?? []).map(({ id }) => id));
  }
  for (const provider of enabled)
    if (
      !firstParty.some((name) => name === provider) &&
      isExact(await catalog(provider), asked)
    )
      return { provider, model: asked };
  throw invalid(
    `No enabled harness has a model called "${asked.slice(0, 80)}". Known: ${[...new Set(known)].slice(0, 30).join(", ")}`,
  );
}

function ownDefaults(
  defaults: NewSessionDefaults | undefined,
  provider: ProviderName,
): ProviderSessionDefaults {
  return {
    ...(defaults?.provider === provider && {
      model: defaults.model,
      serviceTier: defaults.serviceTier,
    }),
    ...defaults?.providers?.[provider],
  };
}

type LaunchOptions = LaunchDefaults & {
  providers: readonly { id: string; supportsPermissionMode?: boolean }[];
  catalog: Catalog;
};

export async function resolveLaunch(
  body: LaunchBody,
  options: LaunchOptions,
): Promise<LaunchBody> {
  const { boss, newSession } = options;
  const named = launchProvider.safeParse(body.provider).data as
    | ProviderName
    | undefined;
  // Any other value is the caller's mistake, for the schema to report.
  if (body.provider !== undefined && !named) return body;
  const asked =
    typeof body.model === "string" && body.model !== "default"
      ? body.model
      : undefined;
  const { provider, model } = await namedLaunch(body, named, asked, options);
  const launch = {
    ...body,
    provider: provider ?? defaultProvider(options),
  };
  // Callers other than a boss are given defaults only when they name neither.
  const next =
    boss !== undefined || (!named && !asked)
      ? await withDefaults(launch, model, {
          ...options,
          workers: ownDefaults(boss?.workers, launch.provider),
          usual: ownDefaults(newSession, launch.provider),
        })
      : {
          ...launch,
          // The model name chose another harness than the caller's router serves.
          ...(!named && leavesCallerRouter(launch, options.callerProvider)
            ? { routing: "direct" }
            : {}),
          model: model ?? (asked ? undefined : body.model),
        };
  return Object.fromEntries(
    Object.entries(next).filter(([, value]) => value !== undefined),
  );
}

/** What the caller's own words choose, with short names replaced. */
async function namedLaunch(
  body: LaunchBody,
  provider: ProviderName | undefined,
  asked: string | undefined,
  { providers, modelNames, catalog }: LaunchOptions,
): Promise<{ provider?: ProviderName; model?: string }> {
  if (!asked) return { provider };
  const enabled = providers.map(({ id }) => id as ProviderName);
  // A router has its own model names, so only the harness is looked up.
  if (isRouted(body))
    return {
      provider:
        provider ??
        (await resolveName(asked, enabled, undefined, catalog)).provider,
      model: asked,
    };
  if (!provider) return resolveName(asked, enabled, modelNames, catalog);
  const name = asked.toLowerCase();
  const saved = savedName(modelNames, name);
  const own = saved?.provider === provider ? saved : undefined;
  if ((!own && !/^[a-z]+$/.test(name)) || !enabled.includes(provider))
    return { provider, model: asked };
  // With its harness named, an exact id means itself whatever names are saved.
  const models = await catalog(provider);
  if (isExact(models, asked)) return { provider, model: asked };
  return own ?? { provider, model: byShortName(models, name) ?? asked };
}

function defaultProvider({
  boss,
  newSession,
  callerProvider,
  providers,
}: LaunchOptions): ProviderName {
  const provider =
    boss?.workers?.provider ?? newSession?.provider ?? callerProvider;
  if (!provider)
    throw invalid("Name a provider or a model: no default is saved");
  if (!providers.some(({ id }) => id === provider))
    throw invalid(`The default provider ${provider} is not enabled; name one`);
  return provider as ProviderName;
}

async function withDefaults(
  body: LaunchBody & { provider: ProviderName },
  named: string | undefined,
  options: LaunchOptions & {
    workers: ProviderSessionDefaults;
    usual: ProviderSessionDefaults;
  },
): Promise<LaunchBody> {
  const { provider } = body;
  const { workers, usual, catalog } = options;
  const routed = isRouted(body);
  const chosen = workers.model ?? usual.model;
  const model = named ?? (routed ? undefined : chosen);
  // A tier or a router pool chosen for one model says nothing about another.
  const forWorkers = !routed && model === chosen ? workers : {};
  const forUsual = !routed && model === usual.model ? usual : {};
  const thinking = thinkingOf(workers) ?? atMostHigh(thinkingOf(usual));
  // The harness's own default suits a model without that effort level.
  const thinks =
    body.thinking === undefined &&
    thinking !== undefined &&
    (model === chosen || (await supports(catalog, provider, model, thinking)));
  const defaults: LaunchBody = {
    serviceTier: forWorkers.serviceTier ?? forUsual.serviceTier,
    thinking: thinks ? thinking : undefined,
    permissionMode: defaultPermissionMode(provider, options),
  };
  if (provider === "antigravity") {
    delete defaults.serviceTier;
    if (defaults.permissionMode === "plan") delete defaults.permissionMode;
    if (defaults.thinking === "off") delete defaults.thinking;
  }
  const sent = Object.entries(body).filter(([, value]) => value !== undefined);
  return {
    ...defaults,
    ...(routed || body.routing !== undefined
      ? {}
      : defaultRouting(body, options.callerProvider, forWorkers, forUsual)),
    ...Object.fromEntries(sent),
    model: model ?? (body.model === "default" ? "default" : undefined),
  };
}

function defaultPermissionMode(
  provider: ProviderName,
  { boss, newSession, providers }: LaunchOptions,
) {
  if (
    providers.find(({ id }) => id === provider)?.supportsPermissionMode ===
    false
  )
    return undefined;
  // A mode chosen for sandboxed sessions is not a choice for this one, because
  // a launch through the API has no sandbox.
  return [boss?.workers, newSession].find(
    (defaults) =>
      defaults?.permissionMode && defaults.sandboxLevel !== "project-write",
  )?.permissionMode;
}

/** Whether a launch cannot use the router account its caller runs on. */
function leavesCallerRouter(
  body: LaunchBody & { provider: ProviderName },
  callerProvider: string | undefined,
) {
  return (
    callerProvider !== undefined &&
    body.provider !== callerProvider &&
    body.routing === undefined &&
    !isRouted(body) &&
    supportsAarRouting(launchProvider.parse(body.provider))
  );
}

/** A pool saved for the boss's sessions, the caller's own, or the usual one. */
function defaultRouting(
  body: LaunchBody & { provider: ProviderName },
  callerProvider: string | undefined,
  workers: ProviderSessionDefaults,
  usual: ProviderSessionDefaults,
): LaunchBody {
  const { provider } = body;
  if (!supportsAarRouting(launchProvider.parse(provider))) return {};
  const pool = workers.routerPoolId
    ? workers
    : usual.routerPoolId && provider !== callerProvider
      ? usual
      : undefined;
  if (!pool)
    return leavesCallerRouter(body, callerProvider)
      ? { routing: "direct" }
      : {};
  return {
    routerId: pool.routerId,
    routerPoolId: pool.routerPoolId,
    routerAccountId: pool.routerAccountId,
    routerPolicy: pool.routerPolicy,
    ...(provider === "claude" && pool.routerClaudeAiConnectors
      ? { routerClaudeAiConnectors: true }
      : {}),
  };
}

function thinkingOf({ thinkingMode, effortLevel }: ProviderSessionDefaults) {
  if (thinkingMode !== "on") return thinkingMode;
  return `on:${effortLevel ?? "high"}` as const;
}

/**
 * New Session defaults are what the operator picks for their own sessions, so a
 * higher effort there is not a choice for sessions agents start. A request, or
 * the settings for a boss's sessions, can still ask for more.
 */
function atMostHigh(thinking: ReturnType<typeof thinkingOf>) {
  return thinking === "on:xhigh" || thinking === "on:max"
    ? "on:high"
    : thinking;
}

async function supports(
  catalog: Catalog,
  provider: ProviderName,
  model: string | undefined,
  thinking: NonNullable<ReturnType<typeof thinkingOf>>,
): Promise<boolean> {
  if (thinking === "off" || thinking === "auto") return true;
  const effort = effortOfThinkingOption(thinking);
  const found = (await catalog(provider))?.find(({ id }) => id === model);
  const levels =
    found?.supportedEffortLevels ??
    found?.supportedReasoningEfforts?.map((level) => level.reasoningEffort);
  return effort !== undefined && levels?.includes(effort) === true;
}
