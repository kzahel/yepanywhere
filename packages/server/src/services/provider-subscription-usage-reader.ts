import type {
  ModelInfo,
  ProviderSubscriptionUsage,
} from "@yep-anywhere/shared";
import type { AgentProvider } from "../sdk/providers/types.js";

const DEFAULT_TTL_MS = 60_000;
/** `agy` is asked less often; an explicit refresh still reads at once. */
const ANTIGRAVITY_TTL_MS = 5 * 60_000;

type UsageProvider = Pick<AgentProvider, "name" | "getSubscriptionUsage">;

interface UsageState {
  cached?: { value: ProviderSubscriptionUsage | null; expiresAt: number };
  pending?: Promise<ProviderSubscriptionUsage | null>;
  /** Survives expiry and failed reads; its `fetchedAt` tells the age. */
  lastObserved?: ProviderSubscriptionUsage;
}

/**
 * One reading per provider instance, shared by the browser route and HTTP v0
 * so that neither repeats a read the other just made.
 */
const states = new WeakMap<UsageProvider, UsageState>();

function stateFor(provider: UsageProvider): UsageState {
  const existing = states.get(provider);
  if (existing) return existing;
  const state: UsageState = {};
  states.set(provider, state);
  return state;
}

/** Null when the login has no subscription quota or the read failed. */
export async function readProviderSubscriptionUsage(
  provider: UsageProvider,
  options: {
    /** Models that scope the windows; null skips the read (signed out). */
    loadModels: () => Promise<readonly ModelInfo[] | null>;
    forceRefresh?: boolean;
    ttlMs?: number;
  },
): Promise<ProviderSubscriptionUsage | null> {
  if (!provider.getSubscriptionUsage) return null;
  const state = stateFor(provider);
  if (!options.forceRefresh) {
    if (state.cached && state.cached.expiresAt > Date.now())
      return state.cached.value;
    if (state.pending) return state.pending;
  }
  const request = (async () => {
    const models = await options.loadModels();
    if (!models) return null;
    try {
      return (await provider.getSubscriptionUsage?.(models)) ?? null;
    } catch {
      return null;
    }
  })();
  state.pending = request;
  try {
    const value = await request;
    // A newer forced read owns the state once it has replaced this one.
    if (state.pending === request) {
      const ttlMs =
        options.ttlMs ??
        (value && provider.name === "antigravity"
          ? ANTIGRAVITY_TTL_MS
          : DEFAULT_TTL_MS);
      state.cached = { value, expiresAt: Date.now() + ttlMs };
      if (value) state.lastObserved = value;
    }
    return value;
  } finally {
    if (state.pending === request) state.pending = undefined;
  }
}

/** The last successful reading, of any age. Never starts one. */
export function lastObservedSubscriptionUsage(
  provider: UsageProvider,
): ProviderSubscriptionUsage | undefined {
  return states.get(provider)?.lastObserved;
}
