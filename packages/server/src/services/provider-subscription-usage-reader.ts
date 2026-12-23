import type {
  ModelInfo,
  ProviderSubscriptionUsage,
} from "@yep-anywhere/shared";
import type { AgentProvider } from "../sdk/providers/types.js";

const DEFAULT_TTL_MS = 60_000;
/**
 * A provider that can estimate its limits is asked rarely, and less often
 * still while it fails to answer. An explicit refresh reads at once.
 */
const ESTIMATED_TTL_MS = 60 * 60_000;
const ESTIMATED_RETRY_MS = 15 * 60_000;
/** Past this age a reading is no longer a basis for estimates. */
const MAX_ESTIMATE_AGE_MS = 24 * 60 * 60_000;

type UsageProvider = Pick<
  AgentProvider,
  "name" | "getSubscriptionUsage" | "estimateSubscriptionUsage"
>;

interface ReadOptions {
  /** Models that scope the windows; null skips the read (signed out). */
  loadModels: () => Promise<readonly ModelInfo[] | null>;
  forceRefresh?: boolean;
  ttlMs?: number;
}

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

function canEstimate(provider: UsageProvider, state: UsageState): boolean {
  return (
    !!provider.estimateSubscriptionUsage &&
    !!state.lastObserved &&
    Date.now() - Date.parse(state.lastObserved.fetchedAt) < MAX_ESTIMATE_AGE_MS
  );
}

/** Ask the provider, replacing any read already under way. */
async function startRead(
  provider: UsageProvider,
  state: UsageState,
  options: ReadOptions,
): Promise<ProviderSubscriptionUsage | null> {
  let signedOut = false;
  const request = (async () => {
    const models = await options.loadModels();
    if (!models) {
      signedOut = true;
      return null;
    }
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
      const defaultTtl =
        !provider.estimateSubscriptionUsage || signedOut
          ? DEFAULT_TTL_MS
          : value
            ? ESTIMATED_TTL_MS
            : ESTIMATED_RETRY_MS;
      state.cached = {
        value,
        expiresAt: Date.now() + (options.ttlMs ?? defaultTtl),
      };
      if (value || signedOut) state.lastObserved = value ?? undefined;
    }
    return value;
  } finally {
    if (state.pending === request) state.pending = undefined;
  }
}

/**
 * Null when the login has no subscription quota or the read failed. Once an
 * estimating provider has a reading, only an explicit refresh waits for the
 * next one; other callers get the estimate while it runs.
 */
export async function readProviderSubscriptionUsage(
  provider: UsageProvider,
  options: ReadOptions,
): Promise<ProviderSubscriptionUsage | null> {
  if (!provider.getSubscriptionUsage) return null;
  const state = stateFor(provider);
  const fresh = !!state.cached && state.cached.expiresAt > Date.now();
  if (options.forceRefresh) {
    const value = await startRead(provider, state, options);
    if (value) return value;
  } else if (canEstimate(provider, state)) {
    if (!fresh && !state.pending)
      void startRead(provider, state, options).catch(() => {});
  } else {
    if (fresh) return state.cached?.value ?? null;
    return state.pending ?? startRead(provider, state, options);
  }
  return canEstimate(provider, state)
    ? ((await lastObservedSubscriptionUsage(provider)) ?? null)
    : null;
}

/**
 * The last successful reading, of any age, brought up to date where the
 * provider can estimate. Never starts a read.
 */
export async function lastObservedSubscriptionUsage(
  provider: UsageProvider,
): Promise<ProviderSubscriptionUsage | undefined> {
  const state = states.get(provider);
  if (!state?.lastObserved || !canEstimate(provider, state))
    return state?.lastObserved;
  return (
    (await provider.estimateSubscriptionUsage?.(state.lastObserved)) ??
    undefined
  );
}
