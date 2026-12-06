/**
 * Browser-local preferences for the experimental multi-host workspace
 * (docs/tactical/203). Both values share the cached localStorage stores, so a
 * write from Development settings or the Active Hosts dialog reaches every
 * subscriber in this tab synchronously and other tabs through storage events.
 */
import type { SavedHost } from "./hostStorage";
import {
  createLocalStorageBoolean,
  createLocalStorageValue,
} from "./localStorageValue";
import { UI_KEYS } from "./storageKeys";

/** Hosts checked by default when the user has not chosen explicitly. */
export const MULTI_HOST_WORKSPACE_DEFAULT_HOST_LIMIT = 5;

export interface MultiHostWorkspacePreferences {
  enabled: boolean;
  /** Explicit checked saved-host ids, or null for the default selection. */
  hostIds: readonly string[] | null;
}

const enabledStore = createLocalStorageBoolean(
  UI_KEYS.multiHostWorkspaceEnabled,
  false,
);
const hostIdsStore = createLocalStorageValue<string>(
  UI_KEYS.multiHostWorkspaceHostIds,
  "",
  (raw) => raw,
);

function parseHostIds(raw: string): readonly string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return [
      ...new Set(parsed.filter((id): id is string => typeof id === "string")),
    ];
  } catch {
    return null;
  }
}

let cachedRaw: string | null = null;
let cachedHostIds: readonly string[] | null = null;
let cachedPreferences: MultiHostWorkspacePreferences = {
  enabled: false,
  hostIds: null,
};

/** Stable snapshot: identity changes only when a preference value changes. */
export function readMultiHostWorkspacePreferences(): MultiHostWorkspacePreferences {
  const raw = hostIdsStore.read();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedHostIds = parseHostIds(raw);
  }
  const enabled = enabledStore.read();
  if (
    cachedPreferences.enabled !== enabled ||
    cachedPreferences.hostIds !== cachedHostIds
  ) {
    cachedPreferences = { enabled, hostIds: cachedHostIds };
  }
  return cachedPreferences;
}

export function setMultiHostWorkspaceEnabled(enabled: boolean): void {
  enabledStore.set(enabled);
}

export function setMultiHostWorkspaceHostIds(
  hostIds: readonly string[] | null,
): void {
  if (hostIds === null) {
    hostIdsStore.reset();
    return;
  }
  hostIdsStore.set(JSON.stringify([...new Set(hostIds)]));
}

export function readMultiHostWorkspaceEnabled(): boolean {
  return enabledStore.read();
}

/** The opt-in alone: all a disabled workspace needs to observe. */
export function subscribeMultiHostWorkspaceEnabled(
  listener: () => void,
): () => void {
  return enabledStore.subscribe(listener);
}

export function subscribeMultiHostWorkspaceHostIds(
  listener: () => void,
): () => void {
  return hostIdsStore.subscribe(listener);
}

export function subscribeMultiHostWorkspacePreferences(
  listener: () => void,
): () => void {
  const unsubscribeEnabled = subscribeMultiHostWorkspaceEnabled(listener);
  const unsubscribeHostIds = subscribeMultiHostWorkspaceHostIds(listener);
  return () => {
    unsubscribeEnabled();
    unsubscribeHostIds();
  };
}

function isWorkspaceRelayHost(host: SavedHost): boolean {
  return host.mode === "relay" && !!host.relayUrl && !!host.relayUsername;
}

/** Saved relay hosts the workspace may offer, in saved-host order. */
export function selectMultiHostWorkspaceCandidates(
  hosts: readonly SavedHost[],
): SavedHost[] {
  return hosts.filter(isWorkspaceRelayHost);
}

/**
 * Checked hosts in saved-host order. Without an explicit choice this is the
 * first five saved relay hosts that hold a resumable session.
 */
export function selectMultiHostWorkspaceHosts(
  hosts: readonly SavedHost[],
  hostIds: readonly string[] | null,
): SavedHost[] {
  const candidates = selectMultiHostWorkspaceCandidates(hosts);
  if (hostIds === null) {
    return candidates
      .filter((host) => !!host.session)
      .slice(0, MULTI_HOST_WORKSPACE_DEFAULT_HOST_LIMIT);
  }
  const checked = new Set(hostIds);
  return candidates.filter((host) => checked.has(host.id));
}
