/**
 * Lightweight UI state shared by the multi-host workspace surfaces
 * (docs/tactical/203): whether the Active Hosts dialog is open, which host
 * the user last worked on, and the sidebar Recent scope. Any surface (the
 * sidebar control, the merged Inbox, Slice 3's host selector) opens the one
 * dialog through `openActiveHostsDialog()`.
 */
import { createLocalStorageValue } from "./localStorageValue";
import { UI_KEYS } from "./storageKeys";

export type MultiHostRecentScope = "all" | "current";

type Listener = () => void;

const dialogListeners = new Set<Listener>();
let dialogOpen = false;

function setDialogOpen(open: boolean): void {
  if (dialogOpen === open) return;
  dialogOpen = open;
  for (const listener of [...dialogListeners]) listener();
}

export function openActiveHostsDialog(): void {
  setDialogOpen(true);
}

export function closeActiveHostsDialog(): void {
  setDialogOpen(false);
}

export function readActiveHostsDialogOpen(): boolean {
  return dialogOpen;
}

export function subscribeActiveHostsDialog(listener: Listener): () => void {
  dialogListeners.add(listener);
  return () => {
    dialogListeners.delete(listener);
  };
}

const lastActiveHostStore = createLocalStorageValue<string>(
  UI_KEYS.multiHostWorkspaceLastActiveHostId,
  "",
  (raw) => raw,
);

/** Remember the workspace host the user last opened or worked on. */
export function recordLastActiveWorkspaceHost(hostId: string): void {
  if (hostId && lastActiveHostStore.read() !== hostId) {
    lastActiveHostStore.set(hostId);
  }
}

export function readLastActiveWorkspaceHostId(): string | null {
  return lastActiveHostStore.read() || null;
}

export function subscribeLastActiveWorkspaceHost(
  listener: Listener,
): () => void {
  return lastActiveHostStore.subscribe(listener);
}

// Empty means "not chosen": All active hosts on the merged Inbox, the
// current host on host-scoped routes.
const recentScopeStore = createLocalStorageValue<MultiHostRecentScope | "">(
  UI_KEYS.multiHostWorkspaceRecentScope,
  "",
  (raw) => (raw === "all" || raw === "current" ? raw : undefined),
);

export function readMultiHostRecentScopeChoice(): MultiHostRecentScope | null {
  return recentScopeStore.read() || null;
}

export function setMultiHostRecentScope(scope: MultiHostRecentScope): void {
  recentScopeStore.set(scope);
}

export function subscribeMultiHostRecentScope(listener: Listener): () => void {
  return recentScopeStore.subscribe(listener);
}

export function resetMultiHostWorkspaceUiForTests(): void {
  dialogOpen = false;
  dialogListeners.clear();
  lastActiveHostStore.reset();
  recentScopeStore.reset();
}
