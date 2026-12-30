import { getSyncedDraftSessionIds } from "./syncedDraftPresence";
import { draftStorage, notifyDraftStorage } from "./draftSyncStorage";
import type { ClientSummarySourceKey } from "./clientSummarySourceKey";
import {
  type DraftAttachmentState,
  draftStorageValueForAttachments,
  draftStorageValueForPendingSend,
  draftStorageValueForText,
  hasDraftContentValue,
  joinDraftTexts,
  readDraftEnvelopeValue,
} from "./draftEnvelope";
import {
  createSessionDraftIndexKey,
  createSessionDraftStorageKey,
  encodeKeyPart,
  LOCAL_CLIENT_SUMMARY_SOURCE_VALUE,
  SESSION_DRAFT_KEY_PREFIX,
  type SessionDraftReference,
  SOURCE_DRAFT_INDEX_KEY_PREFIX,
  SOURCE_DRAFT_PRESENCE_KEY_PREFIX,
} from "./sessionDraftKeys";
import {
  reconcileSessionDraftPresence,
  syncDraftPresence,
} from "./sessionDraftPresence";

export {
  createSessionDraftStorageKey,
  isSessionDraftStorageKey,
  type SessionDraftReference,
} from "./sessionDraftKeys";

function readLegacyDraftIndex(sourceKey: ClientSummarySourceKey): Set<string> {
  try {
    const raw = draftStorage.getItem(createSessionDraftIndexKey(sourceKey));
    if (!raw) {
      return new Set();
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return new Set();
    }
    return new Set(parsed.filter((item) => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function readDraftPresenceIndex(
  sourceKey: ClientSummarySourceKey,
): Set<string> {
  const result = new Set<string>();
  try {
    const prefix = `${SOURCE_DRAFT_PRESENCE_KEY_PREFIX}${encodeKeyPart(
      sourceKey,
    )}:`;
    for (const key of draftStorage.keys()) {
      if (!key?.startsWith(prefix)) continue;
      const encodedSessionId = key.slice(prefix.length);
      if (!encodedSessionId) continue;
      try {
        result.add(decodeURIComponent(encodedSessionId));
      } catch {
        // A malformed private marker cannot identify a session.
      }
    }
  } catch {
    // localStorage might be unavailable.
  }
  return result;
}

export function updateSessionDraftIndex(
  reference: SessionDraftReference,
  value: string | null | undefined,
): boolean {
  return syncDraftPresence(draftStorage, reference, hasDraftContentValue(value))
    .changed;
}

function persistSessionDraftEnvelope(
  reference: SessionDraftReference,
  update: (previousValue: string | null) => string | null,
): void {
  try {
    const key = createSessionDraftStorageKey(reference);
    const previousValue = draftStorage.getItem(key);
    const nextValue = update(previousValue);
    // Rewriting an unchanged value would still reach draft sync as an edit,
    // which begins a submission when it carries a sent draft's marker.
    if (nextValue === previousValue) return;
    if (nextValue) {
      draftStorage.setItem(key, nextValue);
    } else {
      draftStorage.removeItem(key);
    }
    reconcileSessionDraftPresence(
      draftStorage,
      reference,
      previousValue,
      nextValue,
    );
  } catch {
    // localStorage might be full or unavailable.
  }
}

export function saveSessionDraft(
  reference: SessionDraftReference,
  value: string,
): void {
  persistSessionDraftEnvelope(reference, (previousValue) =>
    draftStorageValueForText(value, previousValue),
  );
}

export function saveSessionDraftAttachmentState(
  reference: SessionDraftReference,
  value: DraftAttachmentState | null,
): void {
  persistSessionDraftEnvelope(reference, (previousValue) =>
    draftStorageValueForAttachments(value, previousValue),
  );
}

/**
 * Puts back what a session's composer gave away, ahead of the draft begun
 * since, whether or not that composer is on the page.
 */
export function returnToSessionDraft(
  reference: SessionDraftReference,
  text: string,
  attachments: DraftAttachmentState | null,
): void {
  persistSessionDraftEnvelope(reference, (previousValue) => {
    const { envelope } = readDraftEnvelopeValue(previousValue);
    // Text marked as sent is a copy its own submission accounts for.
    const next =
      envelope?.pendingSendAt === undefined ? (envelope?.text ?? "") : "";
    const later = envelope?.attachments?.refs ?? [];
    const returned = attachments && {
      ...attachments,
      refs: [
        ...attachments.refs,
        ...later.filter(
          ({ id }) => !attachments.refs.some((ref) => ref.id === id),
        ),
      ],
    };
    return draftStorageValueForText(
      joinDraftTexts(text, next),
      returned
        ? draftStorageValueForAttachments(returned, previousValue)
        : previousValue,
    );
  });
  notifyDraftStorage(createSessionDraftStorageKey(reference));
}

export function markSessionDraftPendingSend(
  reference: SessionDraftReference,
  sentAtMs: number,
): void {
  persistSessionDraftEnvelope(
    reference,
    (previousValue) =>
      draftStorageValueForPendingSend(previousValue, sentAtMs) ?? previousValue,
  );
}

export function removeSessionDraft(reference: SessionDraftReference): void {
  try {
    const key = createSessionDraftStorageKey(reference);
    const previousValue = draftStorage.getItem(key);
    draftStorage.removeItem(key);
    reconcileSessionDraftPresence(draftStorage, reference, previousValue, null);
  } catch {
    // localStorage might be unavailable.
  }
}

export function scanSessionDraftIds(
  sourceKey = LOCAL_CLIENT_SUMMARY_SOURCE_VALUE as ClientSummarySourceKey,
): Set<string> {
  const result = new Set<string>(getSyncedDraftSessionIds(sourceKey));

  try {
    const legacySessionIds = readLegacyDraftIndex(sourceKey);
    const indexedSessionIds = readDraftPresenceIndex(sourceKey);
    for (const sessionId of legacySessionIds) {
      indexedSessionIds.add(sessionId);
    }
    let migratedLegacyIndex = true;
    for (const sessionId of indexedSessionIds) {
      const value = draftStorage.getItem(
        createSessionDraftStorageKey({ sourceKey, sessionId }),
      );
      if (hasDraftContentValue(value)) {
        result.add(sessionId);
      }
      const synchronized = syncDraftPresence(
        draftStorage,
        { sourceKey, sessionId },
        hasDraftContentValue(value),
      ).synchronized;
      if (
        legacySessionIds.has(sessionId) &&
        hasDraftContentValue(value) &&
        !synchronized
      ) {
        migratedLegacyIndex = false;
      }
    }
    if (legacySessionIds.size > 0 && migratedLegacyIndex) {
      draftStorage.removeItem(createSessionDraftIndexKey(sourceKey));
    }

    if (sourceKey !== LOCAL_CLIENT_SUMMARY_SOURCE_VALUE) {
      return result;
    }

    // Compatibility: local-only legacy drafts predate the index. Read them only
    // for the local source, and backfill the index for non-empty keys.
    for (const key of draftStorage.keys()) {
      if (
        !key?.startsWith(SESSION_DRAFT_KEY_PREFIX) ||
        key.startsWith(SOURCE_DRAFT_INDEX_KEY_PREFIX)
      ) {
        continue;
      }
      const value = draftStorage.getItem(key);
      if (hasDraftContentValue(value)) {
        const sessionId = key.slice(SESSION_DRAFT_KEY_PREFIX.length);
        result.add(sessionId);
        updateSessionDraftIndex({ sourceKey, sessionId }, value);
      }
    }
  } catch {
    // localStorage might be unavailable.
  }

  return result;
}
