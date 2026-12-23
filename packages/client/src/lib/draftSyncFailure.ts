/**
 * A sync failure is worth a notice only once the ten-second automatic retries
 * have kept failing this long. One dropped request leaves the text stored
 * locally and heals itself; a warning over the composer for it is noise.
 */
export const SYNC_FAILURE_NOTICE_MS = 15_000;

interface SyncFailureState {
  error?: string;
  rejectedStatus?: number;
  failingSince?: number;
  failurePersists?: boolean;
}

export function noteSyncAttempt(e: SyncFailureState, failed: boolean): void {
  if (!failed) {
    e.failingSince = e.failurePersists = undefined;
    return;
  }
  e.failingSince ??= Date.now();
  e.failurePersists = Date.now() - e.failingSince >= SYNC_FAILURE_NOTICE_MS;
}

/** Storage failures and refused requests never heal alone: always shown. */
export function syncErrorVisible(e: SyncFailureState): boolean {
  return (
    !!e.error &&
    (e.error !== "sync" || !!e.rejectedStatus || !!e.failurePersists)
  );
}
