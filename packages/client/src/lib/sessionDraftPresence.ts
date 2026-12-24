import { hasDraftContentValue } from "./draftEnvelope";
import { publishDraftPresenceChange } from "./draftPresenceEvents";
import {
  createSessionDraftPresenceKey,
  createSessionDraftStorageKey,
  type SessionDraftReference,
} from "./sessionDraftKeys";
import { getSyncedDraftSessionIds } from "./syncedDraftPresence";

/**
 * Callers pass `draftStorage`: draft sync, which defines it, reconciles
 * presence too, so importing it here would be a cycle.
 */
type DraftPresenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function syncDraftPresence(
  storage: DraftPresenceStorage,
  reference: SessionDraftReference,
  shouldContain: boolean,
): { changed: boolean; synchronized: boolean } {
  try {
    const key = createSessionDraftPresenceKey(reference);
    const contains = storage.getItem(key) !== null;
    if (contains === shouldContain) {
      return { changed: false, synchronized: true };
    }
    if (shouldContain) {
      storage.setItem(key, "1");
    } else {
      storage.removeItem(key);
    }
    return { changed: true, synchronized: true };
  } catch {
    return { changed: false, synchronized: false };
  }
}

/** Keep same-tab consumers aligned with the local body and remote metadata. */
export function reconcileSessionDraftPresence(
  storage: DraftPresenceStorage,
  reference: SessionDraftReference,
  previousValue: string | null | undefined,
  nextValue: string | null | undefined,
): void {
  // Repair markers even when both bodies have the same presence.
  syncDraftPresence(storage, reference, hasDraftContentValue(nextValue));
  const remoteHasContent = getSyncedDraftSessionIds(reference.sourceKey).has(
    reference.sessionId,
  );
  const previousHasContent =
    remoteHasContent || hasDraftContentValue(previousValue);
  const nextHasContent = remoteHasContent || hasDraftContentValue(nextValue);
  if (previousHasContent !== nextHasContent) {
    publishDraftPresenceChange({
      storageKey: createSessionDraftStorageKey(reference),
      hasContent: nextHasContent,
      sessionDraft: reference,
    });
  }
}
